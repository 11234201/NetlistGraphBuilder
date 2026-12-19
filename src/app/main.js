import { readWorkbenchViewContext } from "./workbench_view_context.js";
import { createWorkbenchElements } from "../ui/workbench_elements.js";
import { createWorkbenchControllers, createViewSessionBridges } from "./workbench_controllers.js";
import { SEARCH_FIRST_NODE_THRESHOLD } from "../domains/netlist/netlist_graph_projection.js";
import { createBrowserWorkspace } from "./browser_workspace.js";
import { createWorkbenchLibraries } from "./workbench_libraries.js";
import { bindWorkbenchInput } from "./workbench_input_bindings.js";
import { createRemoteNetlistContext } from "./remote_netlist_context.js";

import { bindWorkbenchEvents } from "./workbench_event_bindings.js";
import { createWorkbenchUi, createWorkbenchProcessLog } from "./workbench_ui_bootstrap.js";
import { createCanvasControls } from "./workbench_canvas_controls.js";

import { createBrowserDownload } from "../platform/browser_download.js";
import { createAppState, hasLoadedDesignSource } from "./appState.js";
import { DEFAULT_LAYOUT_POLICY } from "../layout/layoutPolicy.js";
import { createSessionSnapshot } from "./sessionState.js";
import { initializeWorkbench } from "./workbench_startup.js";
import { createDomainWorkbench } from "./domain_workbench.js";

const state = createAppState(DEFAULT_LAYOUT_POLICY);
const { domainRouter, domainRegistry, netlistFeature, activity, renderGeneration,
  documents, viewSessions, workspaceJobs, workspaceExecution, importRequests
} = createBrowserWorkspace((...args) => logProcess(...args));
const browserDownload = createBrowserDownload();
const actions = createWorkbenchControllers({
  state, activity, getElements: () => elements, routeAction: domainRouter.route,
  services: {
    SEARCH_FIRST_NODE_THRESHOLD, browserDownload, documents, viewSessions, workspaceJobs,
    workspaceExecution, importRequests, netlistFeature, renderGeneration,
    refreshWorkbenchContext: () => workbenchUi.refresh(),
    readCellLibrary: () => libertyService.read(),
    get cellConfigUseCases() { return cellConfigUseCases; },
    get processLogController() { return processLogController; },
    get clearSearch() { return clearSearch; },
    get handleSearchInput() { return handleSearchInput; },
    get compareViewSessions() { return compareViewSessions; },
    get singleViewSession() { return singleViewSession; },
    get layoutSpacingController() { return layoutSpacingController; },
    get moduleHierarchyController() { return moduleHierarchyController; },
    get schematicSelectionController() { return schematicSelectionController; },
    get timingDisplayController() { return timingDisplayController; },
    get wheelGestureController() { return wheelGestureController; }
  }
});

const { setStatus, logProcess, selectModule, applyCompareSelection, scopeSearchIndex, exportCurrentSvg } = actions;
const { singleViewSession, compareViewSessions } = createViewSessionBridges(state, viewSessions, actions.noteViewCommandDispatch);

const elements = createWorkbenchElements(document);
const domainWorkbench = createDomainWorkbench({ document, windowTarget: window, activity, registry: domainRegistry,
  documents, sessions: viewSessions, jobs: workspaceJobs, download: browserDownload,
  netlistSearchGraph: actions.readSearchGraph,
  importRequests, canStartAigCollection: () => !state.currentSourceLabel || state.currentSourceLabel === "built-in sample", clearSearch: () => clearSearch(),
  setStatus, logProcess, suspendLegacy: () => workspaceJobs.cancelDocument(state.document?.documentId) });
domainRouter.connect(domainWorkbench.routeCommand);
const processLogController = createWorkbenchProcessLog({ activity, elements, windowTarget: window, setStatus, browserDownload });
const remoteContext = createRemoteNetlistContext(state, viewSessions, { ...actions.providerCommands, logProcess,
  refreshHierarchy: () => actions.renderModuleHierarchy(), search: query => domainWorkbench.search(scopeSearchIndex(state.searchIndex), query) });
const { moduleHierarchyController, schematicSelectionController, layoutSpacingController, timingDisplayController, wheelGestureController } = createCanvasControls({
  elements, selectModule, applyCompareSelection, ...remoteContext.hierarchyControls,
  handleSingleNodeSelection: actions.handleSingleNodeSelection,
  handleSingleNetSelection: actions.handleSingleNetSelection,
  readSpacing: () => state.layoutPolicy.spacing,
  commitLayoutSpacing: actions.commitLayoutSpacing,
  readTimingPolicy: () => state.timingDisplayPolicy,
  commitTimingDisplayPolicy: actions.commitTimingDisplayPolicy,
  applyPendingWheelGesture: actions.applyPendingWheelGesture,
  commitViewHistory: actions.commitViewHistory
});

const {cellConfigUseCases,libertyService,libertyController,loadCellConfig} = createWorkbenchLibraries({
  elements, readContext:() => ({compareActive:state.compare.active, hasModule:Boolean(state.currentModule), selectedNodeId:state.selectedNodeId}),
  cancelJobs:() => workspaceJobs.cancelDocument(state.document?.documentId), renderSingle:actions.rerenderPreservingView,
  renderCompare:actions.renderCompareGraphs, readCellConfig:() => state.cellConfig, writeCellConfig:value => { state.cellConfig = value; },
  setStatus, logProcess
});
const remoteInput = bindWorkbenchInput({
  elements, document, windowTarget: window, activity, importRequests,
  loadNetlistText: actions.loadQuickInputText, loadLibertyText: libertyController.load, domainWorkbench,
  ...remoteContext, exportCurrentSvg, selectModule,
  createRemoteNavigation: actions.createRemoteNavigation, clearSearch: () => clearSearch(), browserDownload,
  runRemoteDesign: actions.runRemoteDesign, libertyController,
  runPathCommand: actions.runPathCommand,
  runNetlistAnalysisCommand: actions.runNetlistAnalysisCommand, processLogController,
  readShell:() => workbenchUi.shell,
  loadCellConfig,
  setStatus, logProcess
});
const { handleSearchInput, clearSearch } = bindWorkbenchEvents({
  elements, windowTarget: window,
  commands: actions, compare: actions.compareSettings,
  refreshViewport: () => workbenchUi.refreshViewport(),
  search: { getIndex: () => scopeSearchIndex(state.searchIndex, { window: true }), search: domainWorkbench.search,
    onChange: (search) => { state.searchQuery = search.searchQuery; } }
});
const workbenchUi = createWorkbenchUi({
  document, windowTarget: window, activity, singleViewSession, compareViewSessions,
  applyTransform: actions.applyTransform, applyCompareTransforms: actions.applyCompareTransforms,
  closeLog: () => processLogController.toggle(false),
  subscribe: (listener) => viewSessions.subscribe(listener),
  domainViewport: domainWorkbench.viewport,
  readCommittedViewportFrame: actions.readCommittedViewportFrame,
  ...readWorkbenchViewContext(state, elements, domainWorkbench),
  logProcess
});

initializeWorkbench({
  windowTarget: window, logProcess,
  setCellConfig: (bundle) => { state.cellConfig = bundle; },
  getSessionSnapshot: () => hasLoadedDesignSource(state) ? createSessionSnapshot(state) : null,
  applySessionPreferences: actions.applySessionPreferences,
  renderLayoutProviderOptions: actions.renderLayoutProviderOptions,
  initializeDomain: domainWorkbench.initialize,
  initializeApplication: actions.initializeApplication, updateCalibrationControls: actions.updateCalibrationControls
}).then(remoteInput);
