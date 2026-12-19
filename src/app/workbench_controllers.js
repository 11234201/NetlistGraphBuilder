import { createSingleViewSessionBridge } from "./single_view_session_bridge.js";
import { createCompareViewSessionBridge } from "./compare_view_session_bridge.js";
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
import { createSelectionNavigationController, selectionNavigationPorts } from "./selection_navigation_controller.js";
import { createSearchNavigationController, searchNavigationPorts } from "./search_navigation_controller.js";
import { createInspectorController, inspectorPorts } from "./inspector_controller.js";
import { createCanvasController, canvasPorts } from "./canvas_controller.js";
import { createGoldenController, goldenPorts } from "./golden_controller.js";
import { createStateCommandsController, stateCommandsPorts } from "./state_commands_controller.js";
import { createCompareCanvasController, compareCanvasPorts } from "./compare_canvas_controller.js";
import { createStatusController, statusPorts } from "./status_controller.js";
import { createPreferencesController, preferencesPorts } from "./preferences_controller.js";
import { createHelpersController, helpersPorts } from "./helpers_controller.js";
import { createLegacyPort } from "./legacy_port.js";
import { SINGLE_NAVIGATION_FIELDS, COMPARE_NAVIGATION_FIELDS } from "./view_navigation_import.js";
import { SINGLE_VIEW_STATE_FIELDS, COMPARE_VIEW_STATE_FIELDS } from "./view_state_import.js";
import { createRemoteRenderCompletion } from "./remote_render_completion.js";
import { buildLiveWorkspace } from "./provider_workspace_query.js";
import { createWorkspaceComputeRuntime } from "../domains/netlist/workspace_compute_runtime.js";
import { bindHierarchyOverviewControls } from "../ui/hierarchy_overview_controls.js";
import { createDebugEditing } from "./debug_editing.js";
import { readNetlistViewSource } from "./compare_source_scope.js";

import { createNavigationAssembly } from "./workbench_navigation_assembly.js";
import { createCanvasAssembly } from "./workbench_canvas_assembly.js";
import { createIoAssembly } from "./workbench_io_assembly.js";

export function createViewSessionBridges(state, sessions, onDispatch) {
  const options = { state, sessions, onDispatch, getDocumentId: side => readNetlistViewSource(state, side).document?.documentId || null };
  return { singleViewSession: createSingleViewSessionBridge(options), compareViewSessions: createCompareViewSessionBridge(options) };
}

// Declarative composition. Each adapter owns its explicit legacy capabilities.
export function createWorkbenchControllers({ state, activity, getElements, services: browserServices,
  routeAction = (_name, action, args) => action(...args) }) {
  const compute = createWorkspaceComputeRuntime(typeof Worker === "function"
    ? () => new Worker(new URL("./workspace_compute_controller.js", import.meta.url), { type: "module" }) : null, { buildLiveWorkspace });
  const actions = Object.create(null);
  const debugEditing = createDebugEditing(() => getElements().canvas?.ownerDocument?.location?.search || "");
  // Resolve peers only after each controller action has its routing and history wrappers.
  // Browser-owned getters remain lazy until the entry has finished wiring the DOM.
  const services = Object.create(browserServices);
  let snapshotCommands;
  const readSelection = side => (side ? services.compareViewSessions.readState(side) : services.singleViewSession.readState()).selectedObjectRef;
  const readSource = side => readNetlistViewSource(state, side);
  const renderCompletion = createRemoteRenderCompletion();
  const readSnapshots = () => snapshotCommands;
  const canvas = createCanvasAssembly({ state, activity, getElements, services, actions, readSource,
    debugEditing, compute, readSnapshots, readNavigation: () => navigation });
  const { presentation, netRouting, mountFor, rendererPreference, onWorkspaceMounted } = canvas;
  const navigation = createNavigationAssembly({ state, activity, getElements, services, actions,
    readSource, readSelection, routeAction, netRouting, presentation, mountFor, readSnapshots });
  const { readAnalysisTarget, validateSavedPath } = navigation;
  const io = createIoAssembly({ state, activity, getElements, services, actions, readSource, readSelection,
    routeAction, compute, debugEditing, netRouting, presentation, onWorkspaceMounted,
    validateSavedPath, readAnalysisTarget, renderCompletion });
  const capabilities = { ...navigation.capabilities, ...canvas.controllerPorts(navigation), ...io.capabilities };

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
    ...capabilities[owner]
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
  }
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
  snapshotCommands = io.bindCommands();
  Object.defineProperties(services, Object.getOwnPropertyDescriptors(actions));
  for (const [owner, , ports] of controllers) {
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
    elementTarget.compareLeftClearTimingButton?.addEventListener("click", () => actions.clearCompareSideTiming("left", { onCommitted: io.refreshCompareSelection }));
    elementTarget.compareRightClearTimingButton?.addEventListener("click", () => actions.clearCompareSideTiming("right", { onCommitted: io.refreshCompareSelection }));
    navigation.bindPanels(elementTarget);
  });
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

export function validateWorkbenchServiceDependency(services, key, owner) {
  const value = services[key];
  const expected = key === "SEARCH_FIRST_NODE_THRESHOLD" ? "number" : OBJECT_SERVICE_KEYS.has(key) ? "object" : "function";
  if ((expected === "object" && (!value || typeof value !== "object")) ||
      (expected !== "object" && typeof value !== expected)) {
    throw new Error(`Invalid service dependency ${key} for ${owner}: expected ${expected}`);
  }
}
