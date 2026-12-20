import { buildModuleFullGraph } from "./moduleWorkspace.js";
import { copyBrowserText } from "../platform/browser_clipboard.js";
import { bindShowPath } from "../ui/show_path_controller.js";
import { createPathDraftSession } from "../application/path_draft_session.js";
import { createSavedPathValidator, netlistPathContext } from "./show_path_context.js";
import { locateNetlistPathNode, navigateShowPathSearchResult, openPathObjectInModule } from "./show_path_navigation.js";
import { netPathKey } from "../domains/netlist/show_path.js";
import { createHierarchyOverviewFocus } from "./hierarchy_overview_focus.js";
import { writeTimingLog } from "./timing_match_log.js";
import { createNetlistStructureBridge } from "./netlist_structure_bridge.js";
import { objectRefToNodeId } from "../domains/netlist/graph_object_refs.js";
import { createCompareWorkspaceIdentity } from "./workspace_identity.js";
import { createWorkbenchSearchScope } from "./workbench_search_scope.js";
import { createCompareSearchNavigation } from "./compare_search_navigation.js";
import { attachPinHierarchyNavigation } from "./pin_hierarchy_workbench.js";
import { writeProcessLogSafely } from "./processLog.js";
import { readNetlistViewSource, timingForView } from "./compare_source_scope.js";
import { createInspectorConnectionScope } from "./inspector_connection_scope.js";
import { readNetlistConnectivityTemplates } from "../domains/netlist/netlist_feature.js";

export function createNavigationAssembly({ state, services, actions, getElements, readSource, readSelection,
  routeAction, activity, netRouting, presentation, mountFor, readSnapshots }) {
  let structure, pathCommand, searchListener;
  const readAnalysisTarget = () => structure?.target() ?? null;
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
    subscribe: listener => { searchListener = listener; },
    logProcess: (...args) => services.logProcess(...args)
  });
  actions.scopeSearchIndex = searchScope.scopeSearchIndex;
  actions.acceptsCompareSearch = searchScope.accepts;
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
  actions.runPathCommand = job => pathCommand(job);
  actions.runNetlistAnalysisCommand = job => structure.command(job);
  const validateSavedPath = createSavedPathValidator(document => ({
    documentId: (document || state.document)?.documentId, moduleLibrary: (document?.model || state.design).modules,
    graphOverrides: document ? null : state.graphOverrides,
    cellConfig: state.cellConfig, cellLibrary: services.readCellLibrary?.(), showAliases: state.showAliases,
    layoutProvider: services.getCurrentLayoutProvider()
  }), graph => services.netlistFeature.pathIndex(graph), buildModuleFullGraph);
  function bindPanels(elementTarget) {
    services.viewSessions.subscribe(searchListener);
    if (elementTarget.pathPanel) pathCommand = bindShowPath(elementTarget.pathPanel, {
      createPathDraftSession,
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
        const timing = timingForView(source, side ? state.compare.sideTiming[side] : state.timing, state.timing);
        return netlistPathContext({ document: source.document, design: { modules: source.modules }, session, side, graph, full,
          occurrence: occurrence?.occurrencePath, rootModuleName: occurrence?.rootModuleName,
          timingPaths: timing?.paths, timingUnit: timing?.unit,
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
  }

  const capabilities = {
    "selection-navigation": { compareSearch, connectionScope: createInspectorConnectionScope({
      readSource, readParentTemplates, readGraph: side => side ? state.compare.graphs[side] : state.graph,
      openTarget: openHierarchyTarget, setStatus: (...args) => services.setStatus(...args),
      logProcess: (...args) => services.logProcess(...args)
    }) },
    "history": { refreshCompareSelection: () => actions.refreshCompareSelection(),
      readSnapshotScopes: () => readSnapshots().currentScopes(), readCompareSource: readSource,
      readCompareIdentity: () => createCompareWorkspaceIdentity(state, services.readCellLibrary?.()),
      restoreSnapshotPair: (...args) => readSnapshots().restoreHistory(...args),
      reframeMountedViewports() {
        for (const side of state.compare.active ? ["left", "right"] : [null]) {
          const target = mountFor(side);
          const graph = side ? state.compare.graphs[side] : state.graph;
          const scene = side ? state.compare.scenes[side] : state.scene;
          presentation.prepareViewport(target, { graph, scene })?.commit();
        }
      } },
    "search-navigation": { compareSearch, acceptExpressionResult: searchScope.acceptsSingleExpression,
      reportNetFocusFailure(error, moduleName) {
        writeProcessLogSafely(services.logProcess, "error", "navigation", "Net connection lookup failed", {
          operation: "search.focus", code: "search.net-connections-failed", view: "single", moduleName,
          documentId: state.document?.documentId, documentRevision: state.document?.sourceRevision,
          sessionId: "single:primary", retainedPreviousView: true, error
        });
      }
    },
    "focus-navigation": { logSelectionZoomFailure(details) {
      const { document } = readSource(details.side);
      writeProcessLogSafely(services.logProcess, "error", "navigation", "Could not zoom to selection", {
        ...details, documentId: document?.documentId, documentRevision: document?.sourceRevision
      }, { onlyIfUnreported: true });
    } },
    "inspector": { netRouting, refreshAnalysis: () => structure?.refresh(),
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
      inspectAnalysis: (side, id) => structure?.inspect(side, id) },
  };
  return { capabilities, navigatePin, validateSavedPath, readAnalysisTarget, bindPanels,
    refresh: mount => structure?.refresh(mount),
    exportScene: (marked, side) => structure?.exportScene(marked, side) ?? marked };
}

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
