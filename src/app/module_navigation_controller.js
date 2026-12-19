import { renderOccurrenceChoices } from "../ui/occurrence_choice_panel.js";
import { findModuleOccurrences, buildModuleHierarchy } from "../domains/netlist/module_hierarchy.js";
import { shouldUseSearchFirst } from "./graphWorkspace.js";
import { saveModuleWorkspace, restoreModuleWorkspace } from "./appState.js";
import { fitViewport } from "./view_query_candidate.js";
import { writeProcessLogSafely } from "./processLog.js";
import { providerNavigationModule } from "./provider_navigation.js";
import { sameOccurrencePath } from "../domains/netlist/graph_object_refs.js";

function changedOccurrence(before, after) {
  return before?.rootModuleName !== after?.rootModuleName ||
    !sameOccurrencePath(before?.occurrencePath || [], after?.occurrencePath || []);
}

// Legacy workbench adapter. State and elements are restricted ports supplied
// by the composition root; peer actions are explicit, late-bound services.
export function createModuleNavigationController({ state, elements, services, activity }) {
  function renderModuleOptions() {
    elements.moduleHierarchyFilter.value = "";
    renderOccurrenceChoicePanel([], "");
    updateModuleHierarchyPicker();
    services.renderCompareModuleOptions();
    renderModuleHierarchy();
  }

  function renderModuleHierarchy() {
    services.moduleHierarchyController.render();
  }

  function renderOccurrenceChoicePanel(occurrences, moduleName) {
    elements.moduleOccurrenceChoices.innerHTML = renderOccurrenceChoices(occurrences, moduleName);
  }

  function handleOccurrenceChoiceClick(event) {
    const button = event.target.closest?.("[data-occurrence-module]");
    if (!button) return;
    let occurrencePath = [];
    try {
      const parsed = JSON.parse(button.dataset.occurrencePath || "[]");
      if (Array.isArray(parsed)) occurrencePath = parsed.filter((item) => typeof item === "string" && item.length > 0);
    } catch {
      occurrencePath = button.dataset.occurrencePath?.split("/").filter(Boolean) || [];
    }
    if (!occurrencePath.length) return;
    event.preventDefault();
    selectModule(button.dataset.occurrenceModule, {
      occurrencePath,
      rootModuleName: button.dataset.occurrenceRoot
    });
  }

  function updateModuleHierarchyPicker() {
    const moduleLabel = state.currentModule?.displayName || "No module";
    const occurrencePath = state.occurrenceContext?.occurrencePath || [];
    const label = occurrencePath.length > 0
      ? `${moduleLabel} @ ${occurrencePath.join(" / ")}`
      : moduleLabel;
    elements.moduleHierarchyCurrent.textContent = label;
    const location = occurrencePath.length ? [state.occurrenceContext.rootModuleName, ...occurrencePath].join(" / ") : "";
    elements.moduleHierarchySummary.title = state.currentModule
      ? `Browse module hierarchy (current: ${location ? moduleLabel + " @ " + location : label})`
      : "Browse module hierarchy";
    elements.moduleHierarchyMenu.hidden = state.compare.active;
    if (state.compare.active) elements.moduleHierarchyMenu.open = false;
  }

  function selectModule(moduleName, options = {}) {
    const module = state.design.modules.find((item) => item.name === moduleName) ||
      providerNavigationModule(state.currentModule, moduleName);
    if (!module) {
      options.onFailed?.(Object.assign(new Error("Module is unavailable"), { code: "MODULE_NOT_FOUND" }));
      return;
    }
    const hasExplicitOccurrencePath = Array.isArray(options.occurrencePath);
    const ambiguousOccurrences = !hasExplicitOccurrencePath
      ? findModuleOccurrences(buildModuleHierarchy(state.design), module.name)
      : [];
    const switchingModule = state.currentModule?.name !== module.name;
    const defaultViewMode = shouldUseSearchFirst(module, services.SEARCH_FIRST_NODE_THRESHOLD) ? "search-first" : "whole";
    const onRendered = graph => {
      options.onRendered?.(graph);
      if (ambiguousOccurrences.length > 1 && !state.occurrenceContext) {
        services.setStatus(`${module.displayName} has ${ambiguousOccurrences.length} hierarchy occurrences; choose one from Module hierarchy`);
      }
    };
    if (activity && !options.deferRender && state.currentModule) {
      const design = state.design;
      const single = moduleViewInput(state, module, options, defaultViewMode);
      return services.renderCurrentModuleGraph({
        ...options, onRendered,
        activityOptions: { operation: "navigation.module", title: `Opening ${module.displayName}`, targetId: "moduleHierarchySummary" },
        viewCandidate: { single, viewportData: fitViewport,
          isCurrent: () => state.design === design,
          commit(workspace) {
            applyDestination({ deferRender: true, historyMode: "restore" });
            if (options.providerView) {
              state.fullGraph = workspace.fullGraph;
              services.singleViewSession.importNavigation(options.providerView);
            } else if (workspace.navigationQuery) services.singleViewSession.importNavigation(workspace.navigationQuery);
          }
        }
      });
    }
    return applyDestination(options);

    function applyDestination({ deferRender, historyMode }) {
      if (deferRender) state.singleWorkspaceIdentity = null;
      if (state.currentModule && switchingModule) {
        saveModuleWorkspace(state, state.currentModule.name);
        services.singleViewSession.dispatch({
          type: "unit.set",
          unitId: module.name,
          viewMode: defaultViewMode
        });
      }
      state.currentModule = module;
      if (switchingModule && !hasExplicitOccurrencePath) state.occurrenceContext = null;
      if (switchingModule) writeProcessLogSafely(services.logProcess, "info", "navigation", `Opened module ${module.displayName}`, { moduleName: module.name });
      const restoredWorkspace = switchingModule && restoreModuleWorkspace(state, module.name, (value) => services.singleViewSession.importNavigation(value));
      const previousOccurrence = state.occurrenceContext;
      if (hasExplicitOccurrencePath) {
        state.occurrenceContext = options.occurrencePath.length
          ? {
            rootModuleName: options.rootModuleName || state.occurrenceContext?.rootModuleName || module.name,
            occurrencePath: [...options.occurrencePath]
          }
          : null;
      }
      if (hasExplicitOccurrencePath) {
        services.singleViewSession.importNavigation({
          ...(changedOccurrence(previousOccurrence, state.occurrenceContext) ? { showPath: null } : {}),
          focusedRootNodeIds: state.focusedRootNodeIds, activeFocusedRootNodeId: state.activeFocusedRootNodeId
        });
      }
      renderOccurrenceChoicePanel(
        !state.occurrenceContext ? ambiguousOccurrences : [],
        module.name
      );
      updateModuleHierarchyPicker();
      renderModuleHierarchy();
      if (switchingModule && !restoredWorkspace) services.singleViewSession.importQuery({ viewMode: defaultViewMode });
      services.setSingleTransform({ x: 0, y: 0, scale: 1 }, { fitNext: true });
      if (!deferRender) {
        services.renderCurrentModuleGraph({ ...options, onRendered });
      }
      if (!deferRender) services.renderStats();
      services.renderDiagnostics();
      services.renderSelection(null);
      services.updateViewControls();
      services.applyTransform();
      if (historyMode !== "restore") services.recordViewHistory();
    }
  }

  return Object.freeze({ renderModuleOptions, renderModuleHierarchy, renderOccurrenceChoicePanel, handleOccurrenceChoiceClick, updateModuleHierarchyPicker, selectModule });
}

// Decode the remembered module in isolation. Its overrides, occurrence and
// roots cannot be borrowed from the module still visible in the old canvas.
function moduleViewInput(state, module, options, defaultViewMode) {
  const { occurrencePath, rootModuleName, navigationFocus } = options;
  const changed = module.name !== state.currentModule.name;
  const draft = { moduleWorkspaces: state.moduleWorkspaces, faninDepth: state.faninDepth, fanoutDepth: state.fanoutDepth };
  if (changed && !restoreModuleWorkspace(draft, module.name)) draft.viewMode = defaultViewMode;
  const { occurrenceContext, ...restored } = draft;
  delete restored.moduleWorkspaces;
  const previous = changed ? occurrenceContext : state.occurrenceContext;
  const next = Array.isArray(occurrencePath)
    ? occurrencePath.length ? { occurrencePath, rootModuleName: rootModuleName || previous?.rootModuleName || module.name } : null
    : previous;
  const moved = changedOccurrence(previous, next);
  return {
    module, ...restored, occurrenceRootModuleName: next?.rootModuleName || null,
    occurrencePath: next?.occurrencePath || null, legacyJoinPlacement: false,
    ...(moved && { showPath: null }), navigationFocus,
    ...(options.providerView && { ...options.providerView, commandRequestId: options.commandRequestId, deferred: options.deferred })
  };
}

export const moduleNavigationPorts = Object.freeze({
  historyActions: {
    "selectModule": "Navigate module",
    "handleOccurrenceChoiceClick": "Open occurrence"
  },
  state: [
    "activeFocusedRootNodeId", "activeSearchResult", "autoGraph", "compare", "compareWorkspaces",
    "coneRootNodeId", "currentModule", "design", "faninDepth", "fanoutDepth",
    "focusedRootNodeIds", "focusedRootRefs", "fullGraph", "graph", "graphOverrides", "showPath", "moduleWorkspaces",
    "nodePositions", "nodeSizes", "occurrenceContext", "restoringViewHistory", "scene", "searchResults",
    "selectedNet", "selectedNodeId", "singleWorkspaceIdentity", "timing", "timingBadgeChoices", "timingBadgePositions",
    "viewHistory", "viewMode", "workspaceArtifactCache"
  ],
  elements: [
    "moduleHierarchyCurrent", "moduleHierarchyFilter", "moduleHierarchyMenu", "moduleHierarchySummary",
    "moduleOccurrenceChoices"
  ],
  services: [
    "SEARCH_FIRST_NODE_THRESHOLD", "applyTransform", "logProcess", "moduleHierarchyController",
    "recordViewHistory", "renderCompareModuleOptions", "renderCurrentModuleGraph", "renderDiagnostics",
    "renderSelection", "renderStats", "setSingleTransform", "setStatus", "singleViewSession",
    "updateViewControls"
  ]
});
