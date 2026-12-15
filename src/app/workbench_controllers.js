import { createSingleViewSessionBridge } from "./single_view_session_bridge.js";
import { readWorkbenchViewportData } from "./workbench_view_context.js";
import { createCompareViewSessionBridge } from "./compare_view_session_bridge.js";
import { buildModuleFullGraph } from "./moduleWorkspace.js";
import { comparePathSnapshot } from "./sessionState.js";
import { copyBrowserText } from "../platform/browser_clipboard.js";
import { paintSchematicSelection } from "../ui/schematic_selection_controller.js";
import { canPersistCanvasView } from "../ui/canvas_gesture_lifecycle.js";
import { findGraphNetEdges, findGraphNodeById, findGraphNodesByName, findGraphPinSelection } from "../domains/netlist/graph_object_refs.js";
import { withSchematicExportHighlights } from "../ui/schematic_export_highlights.js";
import { bindShowPath } from "../ui/show_path_controller.js";
import { createSavedPathValidator, netlistPathContext } from "./show_path_context.js";
import { locateNetlistPathNode, navigateShowPathSearchResult, openPathObjectInModule } from "./show_path_navigation.js";
import { netPathKey } from "../domains/netlist/show_path.js";
import { createSessionPersistenceController, sessionPersistencePorts } from "./session_persistence_controller.js";
import { createInputController, inputPorts } from "./input_controller.js";
import { createSidebarController, sidebarPorts } from "./sidebar_controller.js";
import { createModuleNavigationController, moduleNavigationPorts } from "./module_navigation_controller.js";
import { createCompareWorkspaceController, compareWorkspacePorts } from "./compare_workspace_controller.js";
import { createHistoryController, historyPorts } from "./history_controller.js";
import { createWorkspaceRenderController, workspaceRenderPorts } from "./workspace_render_controller.js";
import { createViewControlsController, viewControlsPorts } from "./view_controls_controller.js";
import { createFocusedRootsController, focusedRootsPorts } from "./focused_roots_controller.js";
import { createFocusNavigationController, focusNavigationPorts } from "./focus_navigation_controller.js";
import { createPresentationController, presentationPorts } from "./presentation_controller.js";
import { createCellConfigController, cellConfigPorts } from "./cell_config_controller.js";
import {
  createSelectionNavigationController,
  selectionNavigationPorts
} from "./selection_navigation_controller.js";
import { createSearchNavigationController, searchNavigationPorts } from "./search_navigation_controller.js";
import { createInspectorController, inspectorPorts } from "./inspector_controller.js";
import { createHierarchyOverviewFocus } from "./hierarchy_overview_focus.js";
import { createCanvasController, canvasPorts } from "./canvas_controller.js";
import { compareTerminalCenteringScope } from "./compare_terminal_centering.js";
import { createGoldenController, goldenPorts } from "./golden_controller.js";
import { createStateCommandsController, stateCommandsPorts } from "./state_commands_controller.js";
import { createCompareCanvasController, compareCanvasPorts } from "./compare_canvas_controller.js";
import { createStatusController, statusPorts } from "./status_controller.js";
import { createPreferencesController, preferencesPorts } from "./preferences_controller.js";
import { createHelpersController, helpersPorts } from "./helpers_controller.js";
import { createLegacyPort } from "./legacy_port.js";
import { SINGLE_NAVIGATION_FIELDS, COMPARE_NAVIGATION_FIELDS } from "./view_navigation_import.js";
import { SINGLE_VIEW_STATE_FIELDS, COMPARE_VIEW_STATE_FIELDS } from "./view_state_import.js";
import { createNetRoutingBridge } from "./net_routing_bridge.js";
import { writeTimingLog } from "./timing_match_log.js";
import { createNetlistStructureBridge } from "./netlist_structure_bridge.js";
import { objectRefToNodeId } from "../domains/netlist/graph_object_refs.js";
import { createRemoteRenderCompletion } from "./remote_render_completion.js";
import { createProviderTimingCommands } from "./provider_timing_commands.js";
import { buildLiveWorkspace } from "./provider_workspace_query.js";
import { createSingleWorkspaceIdentity, createCompareWorkspaceIdentity } from "./workspace_identity.js";
import { createRemoteDesignCommands } from "./remote_design_commands.js";
import { createNavigationPort } from "./remote_navigation_port.js";
import { createWorkbenchSearchScope } from "./workbench_search_scope.js";
import { createCompareSearchNavigation } from "./compare_search_navigation.js";
import { retainedSingleNodeSelection } from "./selection_restore.js";
import { attachPinHierarchyNavigation } from "./pin_hierarchy_workbench.js";
import { createWorkspacePresentation } from "./workspace_presentation.js";
import { createWorkspaceComputeRuntime } from "../domains/netlist/workspace_compute_runtime.js";
import { createRendererPreference } from "./renderer_preference.js";
import { writeProcessLogSafely } from "./processLog.js";
import { createCanvasViewportHost } from "../render/canvas/canvas_viewport_host.js";
import { scheduleAdjustedCommit } from "./adjusted_canvas.js";
import { bindHierarchyOverviewControls } from "../ui/hierarchy_overview_controls.js";
import { createDebugEditing } from "./debug_editing.js";
import { createWorkspaceViewportCommit } from "./workspace_viewport_commit.js";
import { readNetlistViewSource } from "./compare_source_scope.js";
import { createInspectorConnectionScope } from "./inspector_connection_scope.js";
import { readNetlistConnectivityTemplates } from "../domains/netlist/netlist_feature.js";
import { createProviderSnapshotCommands } from "./provider_snapshot_commands.js";
import { createCompareState, saveCompareWorkspace, restoreCompareWorkspace } from "./appState.js";
import { preparePairCandidate } from "./compare_view_candidate.js";
import { prepareCompareWorkspace, buildCompareSideWorkspace, assembleCompareWorkspace } from "./compareWorkspace.js";

export function createViewSessionBridges(state, sessions, onDispatch) {
  const options = { state, sessions, onDispatch, getDocumentId: side => readNetlistViewSource(state, side).document?.documentId || null };
  return { singleViewSession: createSingleViewSessionBridge(options), compareViewSessions: createCompareViewSessionBridge(options) };
}

// Declarative composition. Each adapter owns its explicit legacy capabilities.
export function createWorkbenchControllers({ state, activity, getElements, services, routeAction = (_name, action, args) => action(...args) }) {
  const compute = createWorkspaceComputeRuntime(typeof Worker === "function"
    ? () => new Worker(new URL("./workspace_compute_controller.js", import.meta.url), { type: "module" }) : null, { buildLiveWorkspace });
  const actions = Object.create(null);
  const debugEditing = createDebugEditing(() => getElements().canvas?.ownerDocument?.location?.search || "");
  let structure, pathCommand, snapshotCommands;
  const readAnalysisTarget = () => structure?.target() ?? null;
  const readSelection = side => (side ? services.compareViewSessions.readState(side) : services.singleViewSession.readState()).selectedObjectRef;
  const readSource = side => readNetlistViewSource(state, side);
  const readParentTemplates = side => readNetlistConnectivityTemplates(readSource(side).document, {
    cellConfig: state.cellConfig, cellLibrary: services.readCellLibrary?.()
  });
  const searchIndexes = new WeakMap();
  const sideSearchIndex = side => {
    const source = readSource(side);
    if (!source.document) return [];
    if (!searchIndexes.has(source.document)) searchIndexes.set(source.document, services.netlistFeature.buildSearchIndex(source.document));
    return searchIndexes.get(source.document);
  };
  const mountFor = side => {
    const elements = getElements();
    return side === "left" ? elements.leftMount : side === "right" ? elements.rightMount : elements.mount;
  };
  const sideOf = target => target === mountFor("left") ? "left" : target === mountFor("right") ? "right" : null;
  function readViewportData(target) {
    const side = sideOf(target);
    return readWorkbenchViewportData({ side, compareActive: state.compare.active,
      documentId: readSource(side).document?.documentId, documentRevision: readSource(side).document?.sourceRevision,
      unitId: side ? state.compare[`${side}ModuleName`] : state.currentModule?.name
    }, () => side ? services.compareViewSessions.readState(side) : services.singleViewSession.readState());
  }
  function scheduleAdjustedDrag({ target, graph, nodeId, isCurrent, commit, preview }) {
    const request = services.renderGeneration.current();
    const canEdit = debugEditing.capture(() => state.calibrationMode);
    const context = { ...readViewportData(target).context, moduleName: graph.moduleName, nodeId,
      provider: graph.layoutProvider, requestId: request.id, outcome: "retained-workspace" };
    scheduleAdjustedCommit({ activity, request, context, editSignal: debugEditing.signal, preview, commit,
      isCurrent: () => canEdit() && isCurrent(), afterPaint: actions.runAfterNextPaint,
      logProcess: services.logProcess, setStatus: services.setStatus });
  }
  const refreshMountedBackend = target => {
    onWorkspaceMounted(target);
    if (state.compare.active) {
      actions.applyCompareHighlights();
      actions.applyCompareTransforms();
    } else actions.applyTransform();
  };
  const presentation = createWorkspacePresentation({
    createCanvasHost: createCanvasViewportHost,
    readPreference: () => rendererPreference.read(),
    logProcess: (...args) => services.logProcess(...args),
    readViewportData,
    commitViewportData: createWorkspaceViewportCommit({ readSingleViewSession: () => services.singleViewSession,
      readCompareViewSessions: () => services.compareViewSessions, sideOf }),
    onBackendReplacement: refreshMountedBackend
  });
  actions.readCommittedViewportFrame = presentation.readCommittedViewportFrame;
  const rendererPreference = createRendererPreference({
    activity, logProcess: (...args) => services.logProcess(...args),
    readContext: () => ({ documentId: state.document?.documentId, documentRevision: state.document?.sourceRevision,
      view: state.compare.active ? "compare" : "single" }),
    readUrl: () => getElements().rendererSelect?.ownerDocument.location.search || "",
    readControl: () => getElements().rendererSelect,
    needsBackend: presentation.needsBackend,
    readViews() {
      const request = services.renderGeneration.current();
      return (state.compare.active ? ["left", "right"] : [null]).flatMap(side => {
        const target = mountFor(side);
        const graph = side ? state.compare.graphs[side] : state.graph;
        const scene = side ? state.compare.scenes[side] : state.scene;
        if (!scene || !presentation.isMounted(target, graph)) return [];
        return [{ side, target, workspace: { graph, scene }, isCurrent: request.isCurrent, renderSignal: request.signal }];
      });
    },
    stage: (views, isCurrent, options) => presentation.stage(views, isCurrent, options.onError, options),
    refresh: refreshMountedBackend,
    setStatus: (...args) => services.setStatus(...args)
  });
  actions.setRendererPreference = async preference => {
    const selected = await rendererPreference.set(preference);
    return state.compare.active
      ? { preference: selected, backends: { A: presentation.backend(mountFor("left")), B: presentation.backend(mountFor("right")) } }
      : { preference: selected, backend: presentation.backend(mountFor(null)) };
  };
  const { navigatePin, openTarget: openHierarchyTarget } = attachPinHierarchyNavigation({ actions, services, readDocumentElement: () => getElements().canvas,
    readContext(side) {
      if (state.compare.active !== Boolean(side)) return null;
      const graph = side ? state.compare.graphs[side] : state.graph;
      const sessionId = side ? `compare:${side}` : "single:primary";
      return { graph, document: readSource(side).document, moduleName: graph?.moduleName,
        sessionId, sessionRevision: services.viewSessions?.get(sessionId)?.sessionRevision,
        ...(side ? state.compare.occurrenceContexts[side] : state.occurrenceContext),
        connectivityOptions: { cellConfig: state.cellConfig, cellLibrary: services.readCellLibrary?.() } };
    },
    readDestination(moduleName, side) {
      const source = readSource(side);
      const saved = side ? null : state.currentModule?.name === moduleName ? state : state.moduleWorkspaces.get(moduleName);
      const workspace = Object.fromEntries(["graphOverrides", "nodePositions", "nodeSizes", "timingBadgeChoices", "timingBadgePositions"]
        .map(key => [key, saved?.[key]]));
      return { module: source.modules.find(item => item.name === moduleName), workspace, documentId: source.document.documentId };
    } });
  const searchScope = createWorkbenchSearchScope({
    readSideIndex: sideSearchIndex,
    readContext: () => ({ document: state.document, active: state.compare.active,
      documents: Object.fromEntries(["left", "right"].map(side => [side, readSource(side).document])),
      occurrences: state.compare.occurrenceContexts,
      modules: { left: state.compare.leftModuleName, right: state.compare.rightModuleName },
      graphs: state.compare.graphs, fullGraphs: state.compare.fullGraphs, singleGraph: state.graph, singleFullGraph: state.fullGraph,
      singleModuleName: state.currentModule?.name,
      singleRootModuleName: state.occurrenceContext?.rootModuleName || state.currentModule?.name,
      outputName: state.compare.outputName, syncRoots: state.compare.focusedRootsSynchronized,
      activeSide: state.compare.activeSide, syncSelection: state.compare.selectionSynchronized,
      syncViewport: state.compare.synchronized }),
    subscribe: (listener) => queueMicrotask(() => services.viewSessions.subscribe(listener)),
    logProcess: (...args) => services.logProcess(...args)
  });
  actions.scopeSearchIndex = searchScope.scopeSearchIndex;
  actions.readSearchGraph = searchScope.readSearchGraph;
  const compareSearch = createCompareSearchNavigation({
    scope: searchScope, readBridge: () => services.compareViewSessions,
    select: (...args) => actions.selectCompareObject(...args), clearSelection: (side) => actions.clearCompareSelection(side),
    rebuild: (options) => actions.renderCompareGraphs(options),
    commitFocus: () => { state.compare.outputName = null; },
    updateControls: () => actions.updateViewControls(),
    setStatus: (...args) => services.setStatus(...args), logProcess: (...args) => services.logProcess(...args),
    hideResults: () => { getElements().searchResults.hidden = true; }
  });
  const renderCompletion = createRemoteRenderCompletion();
  actions.runPathCommand = job => pathCommand(job);
  actions.runNetlistAnalysisCommand = job => structure.command(job);
  const netRouting = createNetRoutingBridge({
    readContext: (side) => ({
      fullGraph: side ? state.compare.fullGraphs[side] : state.fullGraph,
      sideOverrides: state.compare.graphOverrides,
      graphOverrides: side ? state.compare.graphOverrides[side] : state.graphOverrides
    }),
    updateOverrides: (side, update) => side
      ? actions.updateCompareOverrides(side, update) : actions.updateSingleOverrides(update),
    rebuild: (side, options) => side ? actions.renderCompareGraphs(options) : actions.renderCurrentModuleGraph({
      ...options,
      onRendered: () => state.selectedNet
        ? actions.setSelectedNet(state.selectedNet, false)
        : actions.setSelectedNode(state.selectedNodeId, false, retainedSingleNodeSelection(
          services.singleViewSession, state.fullGraph, state.graph, state.selectedNodeId))
    })
  });
  const refreshCompareSelection = () => {
    if (state.compare.active && state.compare.selectedName && state.compare.selectedKind) {
      actions.refreshCompareSelection();
    }
  };
  const validateSavedPath = createSavedPathValidator(document => ({
    documentId: (document || state.document)?.documentId, moduleLibrary: (document?.model || state.design).modules,
    graphOverrides: document ? null : state.graphOverrides,
    cellConfig: state.cellConfig, cellLibrary: services.readCellLibrary?.(), showAliases: state.showAliases,
    layoutProvider: services.getCurrentLayoutProvider()
  }), graph => services.netlistFeature.pathIndex(graph), buildModuleFullGraph);
  function onWorkspaceMounted(mount) {
    if (mount === getElements().mount && !state.compare.active) {
      const selected = services.singleViewSession?.readState().selectedObjectRef;
      const displayedNode = findGraphNodeById(state.graph, state.selectedNodeId);
      paintSchematicSelection(mount, displayedNode?.id || state.selectedNodeId, state.selectedNet,
        { edgeIds: state.selectedNet ? findGraphNetEdges(state.graph, state.selectedNet).map(edge => edge.id) : [],
          ...findGraphPinSelection(state.graph, displayedNode?.id, selected?.terminalId),
          ...(selected && selected.kind !== "net" ? {
            nodeIds: findGraphNodesByName(state.graph, selected.kind, selected.localId, selected.occurrencePath).map(node => node.id)
          } : {}) });
      if (!selected || (selected.kind === "wiring" && !findGraphNodeById(state.fullGraph, state.selectedNodeId))) {
        actions.renderSelection(displayedNode);
      }
    }
    structure?.refresh(mount);
  }
  const wire = (owner, factory, ports) => factory({
    ...(["focus-navigation", "focused-roots", "view-controls", "cell-config"].includes(owner) ? { readAnalysisTarget } : {}),
    ...(["module-navigation", "search-navigation", "selection-navigation", "focus-navigation", "history", "view-controls", "focused-roots", "presentation", "golden"].includes(owner) ? { activity } : {}),
    ...(["canvas", "compare-canvas", "inspector", "golden"].includes(owner) ? { debugEditing } : {}),
    state: createLegacyPort(() => state, ports.state, {
      writable: true,
      readOnly: [...SINGLE_NAVIGATION_FIELDS, ...SINGLE_VIEW_STATE_FIELDS],
      nestedReadOnly: { compare: [...COMPARE_NAVIGATION_FIELDS, ...COMPARE_VIEW_STATE_FIELDS] },
      nestedFields: { compare: COMPARE_FIELDS_BY_CONTROLLER[owner] || [] }
    }),
    elements: createLegacyPort(getElements, ports.elements),
    services: createLegacyPort(() => services, ports.services),
    ...(owner === "canvas" ? { navigatePin, scheduleAdjustedDrag, compute, activity } : {}),
    ...(owner === "selection-navigation" ? { compareSearch, connectionScope: createInspectorConnectionScope({
      readSource, readParentTemplates, readGraph: side => side ? state.compare.graphs[side] : state.graph,
      openTarget: openHierarchyTarget, setStatus: (...args) => services.setStatus(...args),
      logProcess: (...args) => services.logProcess(...args)
    }) } : {}),
    ...(owner === "presentation" ? { syncTiming: () => services.timingDisplayController.sync() } : {}),
    ...(owner === "compare-canvas" ? { scheduleAdjustedDrag, compute, activity, isCompareActive: () => state.compare.active,
      changeFocusedRoots: (...args) => actions.changeFocusedRoots(...args),
      readTerminalCenteringScope: () => compareTerminalCenteringScope(state.compare) } : {}),
    ...(owner === "history" ? { refreshCompareSelection: () => actions.refreshCompareSelection(),
      readSnapshotScopes: () => snapshotCommands.currentScopes(), readCompareSource: readSource,
      readCompareIdentity: () => createCompareWorkspaceIdentity(state, services.readCellLibrary?.()),
      restoreSnapshotPair: (...args) => snapshotCommands.restoreHistory(...args),
      reframeMountedViewports() {
        for (const side of state.compare.active ? ["left", "right"] : [null]) {
          const target = mountFor(side);
          const graph = side ? state.compare.graphs[side] : state.graph;
          const scene = side ? state.compare.scenes[side] : state.scene;
          presentation.prepareViewport(target, { graph, scene })?.commit();
        }
      } } : {}),
    ...(owner === "search-navigation" ? { compareSearch, acceptExpressionResult: searchScope.acceptsSingleExpression } : {}),
    ...(owner === "focus-navigation" ? { logSelectionZoomFailure(details) {
      const { document } = readSource(details.side);
      writeProcessLogSafely(services.logProcess, "error", "navigation", "Could not zoom to selection", {
        ...details, documentId: document?.documentId, documentRevision: document?.sourceRevision
      }, { onlyIfUnreported: true });
    } } : {}),
    ...(owner === "golden" ? { validateSavedPath, readCompareSource: readSource,
      isNetlistActive: () => !getElements().canvas?.ownerDocument?.body?.classList?.contains("has-domain-workspace"),
      exportScene(scene, side) {
        const elements = getElements();
        const marked = withSchematicExportHighlights(scene, side === "left" ? elements.leftMount : side === "right" ? elements.rightMount : elements.mount);
        return structure?.exportScene(marked, side) ?? marked;
      } } : {}),
    ...(owner === "input" ? { validateSavedPath, activity,
      readPair: (left, right) => preparePairCandidate(state, left, right, { createCompareState, restoreCompareWorkspace }),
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
    } } : {}),
    ...(owner === "session-persistence" ? { readComparePath: () => comparePathSnapshot(state),
      canPersist: () => canPersistCanvasView(getElements().canvas)
    } : {}),
    ...(owner === "inspector" ? { netRouting, refreshAnalysis: () => structure?.refresh(),
      readParentTemplates,
      logSelectionFailure: details => logInspectionWarning(state, services,
        details.operation === "netlist.inspector.list" ? "Inspector list unavailable" : "Details unavailable for this selection", details),
      selectProviderPeer({ node, edge, name, objectRef }, side) {
        if (side) return actions.selectCompareObject(node ? node.kind === "cell" ? "cell" : "port" : "net",
          node?.id || name, true, side, true, { localOnly: true, objectRef });
        if (node) {
          actions.setSelectedNode(node.id, true, { objectRef });
          actions.centerGraphPoint({ x: node.x + node.width / 2, y: node.y + node.height / 2 }, node.width);
        } else {
          actions.setSelectedNet(name);
          const center = services.getEdgeCenter(edge);
          if (center) actions.centerGraphPoint(center);
        }
      },
      logParentFailure: details => logInspectionWarning(state, services,
        "Parent connection mapping unavailable", details),
      readCompareSource: readSource,
      readProviderInspectionScope(side) {
        if (state.compare.active !== Boolean(side)) return null;
        const { document, scope } = readSource(side);
        return { documentId: document?.documentId, sourceRevision: scope.sourceRevision, unitId: scope.moduleName,
          rootModuleName: scope.rootModuleName, occurrencePath: scope.occurrencePath };
      },
      reportProviderInspectionFailure(error, details) {
        writeProcessLogSafely(services.logProcess, "warning", "navigation", "Projected source inspection is unavailable", {
          operation: "provider.source.inspect", code: "provider.source-inspection-unavailable",
          documentId: state.document?.documentId, documentRevision: state.document?.sourceRevision, ...details, error
        }, { onlyIfUnreported: true });
      },
      focusOverviewGlue: createHierarchyOverviewFocus({
        readScope(side) {
          if (!state.document?.documentId || state.compare.active !== Boolean(side)) return null;
          const graph = side ? state.compare.graphs[side] : state.graph;
          const fullGraph = side ? state.compare.fullGraphs[side] : state.fullGraph;
          const session = side ? services.compareViewSessions.readState(side) : services.singleViewSession.readState();
          return {
            graph, fullGraph, sessionId: session.sessionId, unitId: session.unitId, documentId: readSource(side).document.documentId,
            documentRevision: readSource(side).document.sourceRevision,
            selectedName: session.selectedObjectRef?.kind === "net" ? session.selectedObjectRef.localId : null,
            outputName: state.compare.outputName, focusedRootNodeIds: state.compare.focusedRootNodeIds,
            activeFocusedRootNodeId: state.compare.activeFocusedRootNodeId
          };
        },
        dispatch: (side, command) => side ? services.compareViewSessions.dispatch(side, command) : services.singleViewSession.dispatch(command),
        runHistory: (metadata, run) => services.runViewHistoryTransaction(metadata, run),
        renderSingle: options => actions.renderCurrentModuleGraph(options),
        renderCompare: options => actions.renderCompareGraphs(options),
        logProcess: (...args) => services.logProcess(...args), setStatus: message => services.setStatus(message)
      }),
      openProjectedNode: (node, side) => openPathObjectInModule(node, side, {
        readScope: side => state.compare.active === Boolean(side) ?
          { document: readSource(side).document, graph: side ? state.compare.graphs[side] : state.graph,
            rootModuleName: (side ? state.compare.occurrenceContexts[side] : state.occurrenceContext)?.rootModuleName ||
              (side ? state.compare[side + "ModuleName"] : state.currentModule?.name) } : null,
        openTarget: openHierarchyTarget, log: services.logProcess, setStatus: services.setStatus
      }),
      readSelection,
      logCellTiming: (side, details) => writeTimingLog(services.logProcess, "info", `Missing timing for ${details.instance}`,
        { operation: "timing.inspect-cell", code: "timing.cell-without-timing", view: side ? "compare" : "single", side, ...details }),
      logBusTrunkInspectionFailure: details => logInspectionWarning(state, services,
        "Bus adapter mapping unavailable for selected connection", details),
      logConnectionSummaryFailure: details => logInspectionWarning(state, services,
        "Connection summary unavailable for selected signal", details),
      logIntervalQueryWarning: details => logInspectionWarning(state, services,
        "Interval record limit reached. Only known signal connections are shown.", details),
      logFanoutInspectionFailure: details => logInspectionWarning(state, services,
        "Fanout connections unavailable for selected node", details),
      logPinSignalsFailure: details => logInspectionWarning(state, services,
        "Pin signals unavailable for selected cell", details),
      logAttributesFailure: details => logInspectionWarning(state, services,
        details.partial ? "Some Inspector attributes are unavailable" : "Attributes unavailable in Inspector", details),
      logAdjustSizeFailure(side, nodeId, error) {
        const graph = side ? state.compare.graphs[side] : state.graph;
        writeProcessLogSafely(services.logProcess, "error", "layout", "Could not apply node size", {
          operation: "adjust.size", code: "adjust.size-failed", error, nodeId, side,
          view: side ? "compare" : "single", moduleName: graph?.moduleName,
          sessionId: side ? `compare:${side}` : "single:primary", documentId: state.document?.documentId,
          documentRevision: state.document?.sourceRevision
        });
      },
      inspectAnalysis: (side, id) => structure?.inspect(side, id) } : {}),
    ...(owner === "workspace-render" ? { activity, compute, mounted: onWorkspaceMounted, presentation } : {}),
    ...(owner === "compare-workspace" ? { activity, compute, presentation, readCompareSource: readSource,
      analyzeCompare: (...args) => snapshotCommands.analyzeCurrent(...args),
      onCompareCommitted: () => snapshotCommands.refresh(), onExit: () => snapshotCommands.close(),
      readWorkspaceIdentity: providerId => createCompareWorkspaceIdentity(state, services.readCellLibrary?.(), providerId) } : {}),
    ...(owner === "cell-config" ? {
      present: (action) => routeAction("presentCellConfig", action, []),
      readCompareSource: readSource,
      readCompareSelection() {
        const { selectedSide: side, selectedName: name, selectedKind: kind, fullGraphs, graphs } = state.compare;
        return side && { side, kind, name, graph: fullGraphs[side] || graphs[side] };
      }
    } : {})
  });
  const controllers = [
    ["input", createInputController, inputPorts], ["sidebar", createSidebarController, sidebarPorts],
    ["module-navigation", createModuleNavigationController, moduleNavigationPorts],
    ["compare-workspace", createCompareWorkspaceController, compareWorkspacePorts],
    ["session-persistence", createSessionPersistenceController, sessionPersistencePorts],
    ["history", createHistoryController, historyPorts], ["workspace-render", createWorkspaceRenderController, workspaceRenderPorts],
    ["view-controls", createViewControlsController, viewControlsPorts], ["focused-roots", createFocusedRootsController, focusedRootsPorts],
    ["focus-navigation", createFocusNavigationController, focusNavigationPorts], ["presentation", createPresentationController, presentationPorts],
    ["cell-config", createCellConfigController, cellConfigPorts], ["selection-navigation", createSelectionNavigationController, selectionNavigationPorts],
    ["search-navigation", createSearchNavigationController, searchNavigationPorts], ["inspector", createInspectorController, inspectorPorts],
    ["canvas", createCanvasController, canvasPorts], ["golden", createGoldenController, goldenPorts],
    ["state-commands", createStateCommandsController, stateCommandsPorts], ["compare-canvas", createCompareCanvasController, compareCanvasPorts],
    ["status", createStatusController, statusPorts], ["preferences", createPreferencesController, preferencesPorts],
    ["helpers", createHelpersController, helpersPorts]
  ];
  for (const [owner, , ports] of controllers) {
    for (const key of ports.state) if (!(key in state)) throw new Error(`Missing state dependency ${key} for ${owner}`);
    for (const key of ports.services) if (!(key in services)) throw new Error(`Missing service dependency ${key} for ${owner}`);
  }
  queueMicrotask(() => {
    const elementTarget = getElements();
    rendererPreference.bind();
    bindHierarchyOverviewControls(elementTarget, side => actions.setViewMode("hierarchy-overview", side),
      () => actions.updateViewControls(), message => actions.setStatus(message));
    for (const [side, mount] of [["left",elementTarget.leftMount],["right",elementTarget.rightMount]])
      mount?.addEventListener("pointerdown", () => {
        if (state.compare.activeSide === side) return;
        services.compareViewSessions.setActiveSide(side);
        actions.updateViewControls();
      });
    for (const [owner, , ports] of controllers) {
      for (const key of ports.elements) if (!(key in elementTarget)) throw new Error(`Missing element dependency ${key} for ${owner}`);
      for (const key of ports.services) validateWorkbenchServiceDependency(services, key, owner);
    }
    elementTarget.compareLeftClearTimingButton?.addEventListener("click", () => actions.clearCompareSideTiming("left", { onCommitted: refreshCompareSelection }));
    elementTarget.compareRightClearTimingButton?.addEventListener("click", () => actions.clearCompareSideTiming("right", { onCommitted: refreshCompareSelection }));
    if (elementTarget.pathPanel) pathCommand = bindShowPath(elementTarget.pathPanel, {
      activity,
      copyText: (text) => copyBrowserText(text, elementTarget.pathPanel.ownerDocument.defaultView.navigator.clipboard),
      navigateResult: (result, preferred) => navigateShowPathSearchResult(result, preferred, {
        accept: searchScope.accepts, read: () => ({ currentModule: state.currentModule?.name,
          compareSide: state.compare.selectedSide, compareGraphs: state.compare.active ? state.compare.graphs : null }),
        selectModule: actions.selectModule, renderSingle: services.renderCurrentModuleGraph,
        exitCompare: actions.exitCompareView, setStatus: actions.setStatus
      }),
      exportSvg: (side) => actions.exportCurrentSvg(side),
      log: services.logProcess, subscribe: (listener) => services.viewSessions.subscribe(listener),
      read: (preferredSide) => routeAction("readShowPath", () => {
        const side = state.compare.active ? preferredSide || state.compare.selectedSide || "left" : null;
        const sessionId = side ? "compare:" + side : "single:primary";
        const session = services.viewSessions.get(sessionId);
        const graph = side ? state.compare.graphs[side] : state.graph;
        const full = side ? state.compare.fullGraphs[side] : state.fullGraph;
        const ref = session?.selectedObjectRef;
        const occurrence = side ? state.compare.occurrenceContexts[side] : state.occurrenceContext;
        const source = readSource(side);
        const timing = side ? source.pinned ? state.compare.sideTiming[side] : state.compare.sideTiming[side] || state.timing : state.timing;
        return netlistPathContext({ document: source.document, design: { modules: source.modules }, session, side, graph, full,
          occurrence: occurrence?.occurrencePath, rootModuleName: occurrence?.rootModuleName, timingPaths: timing?.paths,
          selectedKey: ref?.kind === "net" ? netPathKey(ref.localId) : ref?.kind === "cross-path" ? ref.localId :
            side ? ref && objectRefToNodeId(ref, full) : state.selectedNodeId,
          feature: services.netlistFeature, render: side ? services.renderCompareGraphs : services.renderCurrentModuleGraph,
          commit: (candidate) => side ? services.compareViewSessions.setShowPath(side, candidate) : services.singleViewSession.setShowPath(candidate),
          remember: () => services.commitViewHistory({ label: "Show Path", affectedSessionIds: [sessionId] }),
          locate(id) {
            const node = graph.nodes.find((n) => n.id === id);
            return locateNetlistPathNode(node, { side, selectSingle: services.setSelectedNode,
              selectCompare: (...args) => actions.selectCompareObject(...args),
              focus(target, targetSide) {
                const mount = targetSide === "left" ? elementTarget.leftMount : targetSide === "right" ? elementTarget.rightMount : elementTarget.mount;
                return services.focusPositionedCell(target, mount, targetSide ? state.compare.transforms[targetSide] : state.transform, (t) => {
                  if (targetSide) { services.setCompareTransform(targetSide, t, false); services.applyCompareTransforms(); }
                  else { services.setSingleTransform(t); services.applyTransform(); }
                });
              } });
          } });
      }, [])
    });
    const panel = elementTarget.netlistAnalysis, detail = elementTarget.netlistAnalysisDetail;
    if (panel && detail) {
      const mountFor = (id) => id === "single" ? elementTarget.mount : id === "left" ? elementTarget.leftMount : elementTarget.rightMount;
      structure = createNetlistStructureBridge({ activity, panel, detail, jobs: services.workspaceJobs,
        readObjectSide: () => state.compare.active ? state.compare.selectedSide : "single",
        onTargetChange() { actions.updateViewControls(); services.refreshWorkbenchContext(); },
        feature: services.netlistFeature, logProcess: services.logProcess, inCompare: () => state.compare.active,
        readContext(id) {
          const single = id === "single", sessionId = single ? "single:primary" : "compare:" + id;
          const graph = single ? state.graph : state.compare.graphs[id];
          const unitId = graph?.moduleName;
          const session = services.viewSessions.get(sessionId);
          const source = readSource(single ? null : id);
          return { document: source.document, sessionId, unitId, sessionReady: Boolean(session && session.documentId === source.document?.documentId && session.unitId === unitId),
            selectedNode: () => single ? state.selectedNodeId : objectRefToNodeId(session.selectedObjectRef, graph),
            occurrencePath: source.scope.occurrencePath,
            unitKey: JSON.stringify([unitId, source.scope.rootModuleName, source.scope.occurrencePath]),
            graph, fullGraph: single ? state.fullGraph : state.compare.fullGraphs[id], mount: mountFor(id) };
        },
        locate(id, bounds) {
          const single = id === "single";
          services.focusPositionedCell(bounds, mountFor(id), single ? state.transform : state.compare.transforms[id], (transform) => {
            if (single) { services.setSingleTransform(transform); services.applyTransform(); }
            else { services.setCompareTransform(id, transform, false); services.applyCompareTransforms(); }
          });
        } });
    }
  });
  const owners = new Map();
  for (const [owner, factory, ports] of controllers) {
    const controller = wire(owner, factory, ports);
    for (const name of Object.keys(ports.historyActions || {})) {
      if (typeof controller[name] !== "function") throw new Error(`Missing history action ${name} for ${owner}`);
    }
    for (const [name, action] of Object.entries(controller)) {
      if (owners.has(name)) throw new Error(`Duplicate controller action ${name}: ${owners.get(name)} and ${owner}`);
      owners.set(name, owner);
      const invoke = ports.historyActions?.[name]
        ? (...args) => args.some((arg) => arg?.historyMode === "restore") ? action(...args)
          : services.runViewHistoryTransaction({ label: ports.historyActions[name] }, () => action(...args))
        : action;
      actions[name] = (...args) => routeAction(name, invoke, args);
      if (name === "bindViewHistoryCallbacks")
        actions[name] = (options, key) => renderCompletion.callbacks(invoke(options, key), key);
      if (name === "renderGraphMount")
        actions[name] = (...args) => renderCompletion.observe(routeAction(name, invoke, args));
    }
  }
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
  snapshotCommands = createProviderSnapshotCommands({ state, getElements, services, actions, presentation, activity, compute, workspace: {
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
  return Object.freeze(actions);
}

const ALL_COMPARE_FIELDS = Object.freeze([
  "active", "showPath", "activeFocusedRootNodeId", "analysis", "autoGraphs", "focusedRootNodeIds", "focusedRootRefs",
  "focusedRootsSynchronized", "fullGraphs", "graphOverrides", "graphs", "layout", "layoutAbortController",
  "leftModuleName", "nodePositions", "nodeSizes", "occurrenceContexts", "outputName", "rightModuleName", "scenes", "selectedKind",
  "activeSide", "selectedName", "selectedSide", "selectedObjectRefs", "selectionSynchronized", "sideTiming", "sideTimingLabels", "singleWorkspaceInvalidated", "synchronized", "timingBadgeChoices",
  "timingBadgePositions", "transforms", "viewportFrames", "viewModes", "wholeRequested", "workspaceIdentity", "presentationPolicies"
]);

const COMPARE_FIELDS_BY_CONTROLLER = Object.freeze({
  "canvas": ["active", "graphs"],
  "cell-config": ["active"],
  "compare-canvas": ["autoGraphs", "focusedRootNodeIds", "focusedRootsSynchronized", "fullGraphs", "graphs", "nodePositions", "nodeSizes", "scenes", "synchronized", "transforms"],
  "compare-workspace": ALL_COMPARE_FIELDS,
  "focus-navigation": ["active", "graphs", "selectedKind", "selectedName", "selectedSide", "selectionSynchronized", "transforms"],
  "focused-roots": ["active", "activeFocusedRootNodeId", "focusedRootNodeIds", "focusedRootRefs", "focusedRootsSynchronized", "fullGraphs", "graphs", "outputName", "selectedKind", "selectedName", "selectedSide", "synchronized", "transforms"],
  "golden": ["active", "scenes", "workspaceIdentity", "graphs", "selectedKind", "selectedName", "selectedSide", "singleWorkspaceInvalidated"],
  "helpers": ["graphOverrides", "nodePositions", "nodeSizes"],
  "history": ALL_COMPARE_FIELDS,
  "input": ["active", "focusedRootsSynchronized", "layoutAbortController", "leftModuleName", "rightModuleName", "selectionSynchronized", "sideTiming", "sideTimingLabels", "synchronized"],
  "inspector": ["active", "analysis", "fullGraphs", "graphs", "leftModuleName", "rightModuleName", "selectedKind", "selectedName", "selectedSide", "selectionSynchronized", "timingBadgeChoices", "timingBadgePositions", "transforms"],
  "module-navigation": ["active"],
  "presentation": ["active", "activeSide", "selectedSide", "presentationPolicies", "graphs", "scenes"],
  "selection-navigation": ["active", "graphs", "selectedSide"],
  "session-persistence": ["focusedRootsSynchronized", "selectionSynchronized", "synchronized", "presentationPolicies", "viewportFrames"],
  "state-commands": ["graphOverrides", "nodePositions", "nodeSizes"],
  "view-controls": ["active", "activeSide", "focusedRootNodeIds", "focusedRootsSynchronized", "fullGraphs", "leftModuleName", "occurrenceContexts", "outputName", "rightModuleName", "selectedKind", "selectedName", "showPath", "synchronized", "viewModes", "wholeRequested"],
  "workspace-render": ["active", "leftModuleName", "rightModuleName", "singleWorkspaceInvalidated"]
});

const OBJECT_SERVICE_KEYS = new Set([
  "browserDownload", "cellConfigUseCases", "compareViewSessions", "documents", "importRequests", "layoutSpacingController",
  "moduleHierarchyController", "netlistFeature", "processLogController", "renderGeneration",
  "schematicSelectionController", "singleViewSession", "timingDisplayController",
  "viewSessions", "wheelGestureController", "workspaceExecution", "workspaceJobs"
]);

function logInspectionWarning(state, services, message, { side, ...details }) {
  // The source itself may have failed validation. Never attribute a failed
  // snapshot read to the global Single document or rethrow it during logging.
  let document, session;
  try {
    document = readNetlistViewSource(state, side).document;
    session = side ? services.compareViewSessions.readState(side) : services.singleViewSession.readState();
  } catch { /* Keep only context available from this view. */ }
  services.logProcess("warning", "navigation", message, {
    // Keep the diagnostic ahead of the variable-depth occurrence path.
    operation: details.operation, code: details.code, ...(details.recordBudget && {
      partial: details.partial, recordBudget: details.recordBudget, outcome: details.outcome }),
    documentId: document?.documentId, documentRevision: document?.sourceRevision,
    sessionId: session?.sessionId || (side ? `compare:${side}` : "single:primary"), view: side ? "compare" : "single", side,
    occurrencePath: session?.selectedObjectRef?.occurrencePath ??
      (side ? state.compare?.occurrenceContexts?.[side] : state.occurrenceContext)?.occurrencePath ?? [],
    ...details
  });
}

export function validateWorkbenchServiceDependency(services, key, owner) {
  const value = services[key];
  const expected = key === "SEARCH_FIRST_NODE_THRESHOLD" ? "number" : OBJECT_SERVICE_KEYS.has(key) ? "object" : "function";
  if ((expected === "object" && (!value || typeof value !== "object")) ||
      (expected !== "object" && typeof value !== expected)) {
    throw new Error(`Invalid service dependency ${key} for ${owner}: expected ${expected}`);
  }
}
