import { writeProcessLogSafely } from "./processLog.js";
import { DISABLED_DEBUG_EDITING } from "./debug_editing.js";
import { cancelCanvasGestures } from "../ui/canvas_gesture_lifecycle.js";
import { warnLegacyCollapse } from "./legacy_display_options.js";
import { pathDisplayBoundaries } from "./show_path_context.js";
import { sanitizeDownloadFileName } from "../platform/browser_download.js";
import { exportSvg, runExportTask, serializeSvgParts } from "../application/export_tasks.js";
import { renderSvgScene } from "../render/svg_scene_renderer.js";
import { createEmptyGraphOverrides } from "./appState.js";
import { resolveLayoutGoldenModule, applyLayoutGoldenState } from "./layoutGoldenImport.js";
import { createLayoutGolden } from "../domains/netlist/layout_golden.js";
import { serializeGolden } from "../domains/netlist/golden_export_runtime.js";
import { cloneGraphOverrides } from "../domains/netlist/graph_overrides.js";
import { compatibleGoldenSizes, prepareGoldenWorkspace } from "../domains/netlist/golden_geometry.js";
import { NETLIST_BUS_PROJECTION_VERSION } from "../domains/netlist/netlist_bus_projection.js";
import { NETLIST_CONNECTION_MODES, normalizeNetlistPresentationPolicy } from "../domains/netlist/netlist_presentation_policy.js";
import { createSourceIdentity } from "../persistence/source_identity.js";
import { findCompareNode } from "./compareWorkspace.js";
import { errorMessage, readErrorField } from "../foundation/log_details.js";
import { fitViewport } from "./view_query_candidate.js";
import { retainedSingleNodeSelection } from "./selection_restore.js";
import { netlistExportHint } from "./netlist_export_policy.js";

// Legacy workbench adapter. State and elements are restricted ports supplied
// by the composition root; peer actions are explicit, late-bound services.
export function createGoldenController({ state, elements, services, activity, exportScene = (scene) => scene,
  readCompareSource, isNetlistActive = () => true, validateSavedPath, debugEditing = DISABLED_DEBUG_EDITING }) {
  function exportCurrentSvg(requestedSide, capture = false, { signal } = {}) {
    const side = state.compare.active && ["left", "right"].includes(requestedSide) ? requestedSide : null;
    if (!side && (state.compare.active || state.compare.singleWorkspaceInvalidated)) {
      if (capture) throw Object.assign(new Error("Choose a committed Compare side to export"),{code:"WORKSPACE_UNAVAILABLE"});
      services.setStatus("Exit Compare before exporting the Single SVG");
      return;
    }
    const graph = side ? state.compare.graphs[side] : state.graph;
    if (!graph || (side ? !state.compare.workspaceIdentity : !state.currentModule || !state.singleWorkspaceIdentity)) {
      if (capture) throw Object.assign(new Error("The requested workspace is not ready to export"),{code:"WORKSPACE_UNAVAILABLE"});
      services.setStatus("Wait for the current Single workspace before exporting SVG");
      return;
    }
    const unit = side ? graph.moduleName : state.currentModule.name;
    const mode = side ? graph.view?.mode || "whole" : state.viewMode;
    const viewSuffix = side ? side + "-" + mode : mode === "whole" ? "whole" : mode + "-depth-" + state.coneDepth;
    const fileName = `${sanitizeDownloadFileName(unit)}-${viewSuffix}.svg`;
    const context = exportContext(graph, unit, mode, side);
    const current = () => isNetlistActive() && (side ? state.compare.active && graph === state.compare.graphs[side]
      : !state.compare.active && graph === state.graph);
    if (!canExport(graph, "svg", capture, fileName, context, current)) return;
    return exportSvg({ activity, capture, signal, context,
      prepare() {
        const scene = exportScene(side ? state.compare.scenes[side] : state.scene, side);
        const display = graph.path ? { boundaries: pathDisplayBoundaries(graph),
          visible: new Set(graph.nodes.map(n => n.id)), truncated: graph.view?.truncated } : {};
        return { scene, path: graph.path, scope: [unit, side, mode].filter(Boolean).join(" · "), display };
      },
      commit(text) {
        if (capture) return { name: fileName, text, mime: "image/svg+xml" };
        services.browserDownload.text(text, fileName, "image/svg+xml");
        writeProcessLogSafely(services.logProcess, "info", "export", `Exported SVG: ${fileName}`, {
          ...context, nodeCount: graph.nodes.length, edgeCount: graph.edges.length
        });
        if (current()) services.setStatus(`Exported SVG: ${fileName}`);
      },
      fail: (error, scope) => reportExportFailure(error, "export-svg", fileName, scope, current())
    });
  }

  function toggleCalibrationMode() {
    if (!debugEditing.enabled) return false;
    state.calibrationMode = !state.calibrationMode;
    debugEditing.invalidate();
    updateCalibrationControls();
    try { cancelCanvasGestures(elements.canvas); }
    catch (error) {
      writeProcessLogSafely(services.logProcess, "error", "layout", "Could not cancel Adjust gesture", {
        operation: "adjust.mode", code: "adjust.gesture-cancel-failed", error,
        documentId: state.document?.documentId, moduleName: state.currentModule?.name,
        view: state.compare.active ? "compare" : "single"
      });
      throw error;
    }
    services.setStatus(state.calibrationMode ? "Layout calibration mode enabled" : "Layout calibration mode disabled");
  }

  function resetLayoutOverrides() {
    return services.runViewHistoryTransaction({ label: "Reset layout overrides" }, resetLayoutOverridesImpl);
  }

  function resetLayoutOverridesImpl() {
    const compare = state.compare.active;
    if (!compare && !state.nodePositions.size && !state.nodeSizes.size && !services.countGraphOverrides()) return;
    const empty = () => ({ nodePositions: new Map(), nodeSizes: new Map(), graphOverrides: createEmptyGraphOverrides() });
    const left = empty(), right = empty();
    const render = compare ? services.renderCompareGraphs : services.renderCurrentModuleGraph;
    return render({
      activityOptions: { operation: "view.reset", title: "Resetting view overrides", targetId: "resetLayoutButton" },
      viewCandidate: compare ? {
        compare: Object.fromEntries(Object.keys(left).map(key => [key, { left: left[key], right: right[key] }])),
        commit() { services.setCompareOverrides("left", left); services.setCompareOverrides("right", right); }
      } : { single: left, commit: () => services.setSingleOverrides(left) }
    });
  }

  function loadLayoutGolden(imported, label, options = {}) {
    return services.runViewHistoryTransaction({ label: `Load Golden: ${label}` }, () => loadLayoutGoldenImpl(imported, label, options));
  }

  function loadLayoutGoldenImpl(imported, label, { signal } = {}) {
    const module = resolveLayoutGoldenModule(state.design, imported, currentPersistenceIdentity());
    let geometryReset = false;

    if (imported.display.showPath) validateSavedPath?.(imported.display.showPath, module, imported.display.occurrenceContext,
      imported.graphOverrides, imported.projection?.connectionMode);
    const savedProjection = imported.projection;
    const savedProjectionVersion = Number.isInteger(savedProjection?.version) ? savedProjection.version : 0;
    const hasKnownProjection = Number.isInteger(savedProjection?.version) && savedProjection.version >= 1 &&
      savedProjection.version <= NETLIST_BUS_PROJECTION_VERSION &&
      NETLIST_CONNECTION_MODES.includes(savedProjection.connectionMode);
    const occurrence = imported.display.occurrenceContext;
    const single = applyLayoutGoldenState({ module, legacyJoinPlacement: false,
      occurrenceRootModuleName: occurrence?.rootModuleName || null,
      occurrencePath: occurrence?.occurrencePath || null }, imported);
    if (hasKnownProjection) single.presentationPolicy = normalizeNetlistPresentationPolicy({
      ...state.presentationPolicy, ...imported.display.presentationPolicy, connectionMode: savedProjection.connectionMode
    });
    const commit = () => {
      if (state.compare.active) services.exitCompareView({ deferSingleRender: true });
      if (state.currentModule?.name !== module.name || imported.display.showPath || occurrence || state.occurrenceContext) {
        services.selectModule(module.name, { deferRender: true,
          occurrencePath: occurrence?.occurrencePath || [], rootModuleName: occurrence?.rootModuleName });
      }
      warnLegacyCollapse(imported.display, services.logProcess, "golden.restore");
      applyLayoutGoldenState(state, imported, (value) => services.singleViewSession.importNavigation(value));
      if (hasKnownProjection) {
        services.singleViewSession.importState({ presentationPolicy: single.presentationPolicy });
        if (elements.netlistConnectionModeSelect) elements.netlistConnectionModeSelect.value = savedProjection.connectionMode;
        if (elements.gateSymbolModeSelect) elements.gateSymbolModeSelect.value = state.presentationPolicy.gateSymbolMode;
      }
      elements.coneDepthInput.value = String(state.coneDepth);
      elements.faninDepthInput.value = String(state.faninDepth);
      elements.fanoutDepthInput.value = String(state.fanoutDepth);
      services.syncLayoutSpacingControls();
      services.setSingleTransform({ x: 0, y: 0, scale: 1 }, { fitNext: true });
      services.setSelectedNode(null);
      services.updateViewControls();
      services.renderStats();
      services.renderDiagnostics();
      updateCalibrationControls();
    };
    const viewCandidate = activity && { single, viewportData: fitViewport, commit };
    if (!viewCandidate) commit();
    const completion = new Promise((resolve, reject) => services.renderCurrentModuleGraph({
      signal, viewCandidate, activityOptions: { operation: "import.golden", title: "Opening Golden" },
      readyMessage: `Loaded Golden ${label}: ${single.nodePositions.size} node position(s)`,
      prepareWorkspace: prepareGoldenWorkspace,
      savedProjectionVersion,
      onWorkspaceCommit: (workspace, context) => {
        if (imported.skippedAmbiguousGeometry) writeProcessLogSafely(services.logProcess, "warning", "import", "Skipped ambiguous expression positions in Golden", {
          operation: "golden.restore", code: "golden.expression-geometry-ambiguous", fileName: label,
          documentId: state.document?.documentId, moduleName: module.name, skipped: imported.skippedAmbiguousGeometry, ...context
        });
        if (!workspace.goldenGeometryRecovery) {
          if (!hasKnownProjection || savedProjection.version !== NETLIST_BUS_PROJECTION_VERSION) {
            const ids = new Set(workspace.autoGraph.nodes.map((node) => node.id));
            const nodePositions = new Map([...state.nodePositions].filter(([id]) => ids.has(id)));
            const sizes = compatibleGoldenSizes(workspace.autoGraph, state.nodeSizes, savedProjectionVersion);
            const nodeSizes = new Map([...sizes].filter(([id]) => ids.has(id)));
            const remeasuredPorts = state.nodeSizes.size - sizes.size;
            const unmatched = state.nodePositions.size - nodePositions.size;
            const hasUnmatchedGeometry = unmatched > 0 || nodeSizes.size !== state.nodeSizes.size;
            if (hasUnmatchedGeometry) {
              services.singleViewSession.importState({ overrides: { nodePositions, nodeSizes, graphOverrides: state.graphOverrides } });
            }
            const skippedBusAdapters = imported.skippedBusAdapterGeometry || 0;
            if (hasUnmatchedGeometry || skippedBusAdapters) {
              writeProcessLogSafely(services.logProcess, "info", "import", "Migrated compatible Golden coordinates", {
                operation: "golden.restore", code: "golden.projection-migrated", fileName: label,
                documentId: state.document?.documentId, documentRevision: state.document?.sourceRevision,
                moduleName: module.name, projectionVersion: savedProjection?.version, skipped: unmatched + skippedBusAdapters,
                ...(skippedBusAdapters ? { skippedBusAdapters } : {}),
                ...(remeasuredPorts ? { remeasuredPorts } : {}),
                outcome: "compatible-coordinates", ...context
              });
            }
          }
          return;
        }
        geometryReset = true;
        services.singleViewSession.importState({ overrides: {
          nodePositions: new Map(), nodeSizes: new Map(), graphOverrides: state.graphOverrides
        } });
        writeProcessLogSafely(services.logProcess, "warning", "import", "Saved Golden coordinates could not be routed; restored automatic layout", {
          operation: "golden.restore", code: "golden.geometry-reset", fileName: label,
          documentId: state.document?.documentId, documentRevision: state.document?.sourceRevision,
          moduleName: module.name, outcome: "automatic-layout", ...context, ...workspace.goldenGeometryRecovery
        });
      },
      onRendered: (graph) => {
        if (geometryReset) services.setStatus(`Loaded Golden ${label}: saved coordinates skipped; restored automatic layout`);
        resolve(graph);
      },
      onFailed: reject,
      onCancelled: () => reject(createImportCancellationError("Golden render was cancelled"))
    }));
    return completion;
  }

  function saveLayoutGolden(capture = false, { diagnostics = false, signal } = {}) {
    if (!state.graph || !state.currentModule || !state.singleWorkspaceIdentity || state.compare.active || state.compare.singleWorkspaceInvalidated) {
      if (capture === true) throw Object.assign(new Error("Single workspace is not ready"), {code:"WORKSPACE_UNAVAILABLE"});
      services.setStatus("Wait for the current Single workspace before saving a Golden");
      return;
    }

    const fileName = `layout-golden-${sanitizeDownloadFileName(state.currentModule.name)}${diagnostics ? "-diagnostics" : ""}.json`;
    const { graph, currentModule } = state;
    const current = () => isNetlistActive() && !state.compare.active && graph === state.graph;
    const context = { ...exportContext(graph, currentModule.name, state.viewMode), diagnostics: diagnostics === true };
    if (!canExport(graph, "golden", capture === true, fileName, context, current)) return;
    return runExportTask({ activity, signal, context, capture: capture === true, operation: "export.golden",
      title: diagnostics ? "Saving Golden diagnostics" : "Saving Golden",
      targetId: diagnostics ? "saveGoldenDiagnosticsButton" : "saveGoldenButton",
      build(task) {
        if (diagnostics) debugEditing.requireEnabled();
        const options = goldenOptions(diagnostics === true);
        if (!task) return createLayoutGolden(graph, { ...options,
          ...(options.diagnostics && { svgSnapshot: renderSvgScene(state.scene) }) });
        const serialize = svgParts => serializeGolden(graph, options,
          { signal: task.signal, onProgress: task.update, svgParts });
        return options.diagnostics ? serializeSvgParts(state.scene, task).then(serialize) : serialize();
      },
      commit(value) {
        if (capture === true) return { text: activity ? value : JSON.stringify(value, null, 2), name: fileName, mime: "application/json" };
        if (activity) services.browserDownload.text(value + "\n", fileName, "application/json");
        else services.browserDownload.json(value, fileName);
        writeProcessLogSafely(services.logProcess, "info", "export", `Exported layout Golden for ${currentModule.displayName}`, context);
        if (current()) services.setStatus(`Saved layout Golden${diagnostics ? " with diagnostics" : ""}: ${fileName}`);
      },
      fail: (error, scope) => reportExportFailure(error, "export-golden", fileName, scope, current())
    });
  }

  function goldenOptions(diagnostics) {
    return {
      identity: currentPersistenceIdentity(),
      layoutOptions: {
        layoutPolicy: state.layoutPolicy,
        graphOverrides: cloneGraphOverrides(state.graphOverrides),
        timingBadgeChoices: { ...state.timingBadgeChoices },
        timingBadgePositions: { ...state.timingBadgePositions },
        display: {
          ...(state.showPath || state.occurrenceContext ? { showPath: state.showPath, occurrenceContext: state.occurrenceContext } : {}), viewMode: state.viewMode,
          coneRootNodeId: state.coneRootNodeId,
          focusedRootNodeIds: state.focusedRootNodeIds,
          focusedRootRefs: state.focusedRootRefs,
          activeFocusedRootNodeId: state.activeFocusedRootNodeId,
          coneDepth: state.coneDepth,
          faninDepth: state.faninDepth,
          fanoutDepth: state.fanoutDepth,
          useFanoutHubs: state.useFanoutHubs,
          presentationPolicy: normalizeNetlistPresentationPolicy(state.presentationPolicy),
        }
      },
      ...(diagnostics && { diagnostics: true, baseGraph: state.autoGraph })
    };
  }

  function exportContext(graph, moduleName, view, side = null) {
    const document = (side && readCompareSource?.(side)?.document) || state.document;
    return { documentId: document?.documentId, documentRevision: document?.sourceRevision,
      sessionId: side ? "compare:" + side : "single:primary", moduleName, view, side, provider: graph.layoutProvider };
  }

  function canExport(graph, format, capture, fileName, context, current) {
    let hint;
    try { hint = netlistExportHint(graph, format); }
    catch (error) {
      if (capture) throw error;
      reportExportFailure(error, "export-" + format, fileName, context, current());
      return false;
    }
    if (!hint) return true;
    if (capture) throw Object.assign(new Error(hint), { code: "WORKSPACE_UNAVAILABLE" });
    services.setStatus(hint);
    return false;
  }

  function reportExportFailure(error, operation, fileName, scope, current) {
    const message = `${operation === "export-svg" ? "SVG" : "Layout Golden"} export failed: ${errorMessage(error)}`;
    writeProcessLogSafely(services.logProcess, "error", "export", message, {
      error, operation, code: readErrorField(error, "code") === "DEBUG_REQUIRED" ? "DEBUG_REQUIRED" : operation === "export-svg" ? "svg.export-failed" : "golden.export-failed",
      fileName, ...scope, recovery: "retained-previous-view"
    });
    if (current) services.setStatus(message);
  }

  function currentPersistenceIdentity() {
    return {
      domainId: state.document?.domainId || "netlist",
      documentId: state.document?.documentId || null,
      unitId: state.currentModule?.name || null,
      sourceIdentity: state.sourceIdentity || createSourceIdentity(
        state.currentSourceLabel || state.document?.source?.name,
        state.currentSource
      )
    };
  }

  function updateCalibrationControls() {
    const active = debugEditing.isActive(state.calibrationMode);
    const debugControls = elements.adjustLayoutButton.closest?.("[data-debug-editing]");
    if (debugControls) debugControls.hidden = !debugEditing.enabled;
    elements.adjustLayoutButton.disabled = !debugEditing.enabled;
    elements.canvas.classList.toggle("is-calibrating", active);
    elements.adjustLayoutButton.classList.toggle("is-active", active);
    elements.adjustLayoutButton.setAttribute("aria-pressed", String(active));
    const singleWorkspaceUnavailable = state.compare.singleWorkspaceInvalidated || !state.singleWorkspaceIdentity;
    const unavailable = state.compare.active || !state.graph || singleWorkspaceUnavailable;
    elements.saveGoldenButton.disabled = unavailable || !!netlistExportHint(state.graph, "golden");
    if (elements.saveGoldenDiagnosticsButton) {
      elements.saveGoldenDiagnosticsButton.hidden = !debugEditing.enabled;
      elements.saveGoldenDiagnosticsButton.disabled = !debugEditing.enabled || elements.saveGoldenButton.disabled;
    }
    elements.exportSvgButton.disabled = unavailable || !!netlistExportHint(state.graph, "svg");
    elements.resetLayoutButton.disabled = state.compare.active
      ? !services.hasCompareLayoutOverrides()
      : state.nodePositions.size === 0 && state.nodeSizes.size === 0 && services.countGraphOverrides() === 0;
    if (state.compare.active) {
      const { selectedSide, selectedName, selectedKind } = state.compare;
      if (!selectedSide || !selectedName) {
        services.renderSelection(null);
        return;
      }
      if (selectedKind === "net") {
        services.renderNetSelection(selectedName, selectedSide);
        return;
      }
      const node = findCompareNode(state.compare.graphs[selectedSide], selectedKind, selectedName);
      if (node) services.renderCompareSelection(selectedSide, node);
    } else if (state.selectedNet) {
      services.renderNetSelection(state.selectedNet);
    } else {
      services.renderSelection(state.graph?.nodes.find((item) => item.id === state.selectedNodeId) || null);
    }
  }

  return Object.freeze({ exportCurrentSvg, toggleCalibrationMode, resetLayoutOverrides, resetLayoutOverridesImpl, loadLayoutGolden, loadLayoutGoldenImpl, saveLayoutGolden, currentPersistenceIdentity, updateCalibrationControls });
}

export const goldenPorts = Object.freeze({
  state: [
    "activeFocusedRootNodeId", "activeSearchResult", "autoGraph", "calibrationMode",
    "compare", "compareWorkspaces", "coneDepth", "coneRootNodeId",
    "currentModule", "currentSource", "currentSourceLabel", "design", "document",
    "faninDepth", "fanoutDepth", "focusedRootNodeIds", "focusedRootRefs", "fullGraph", "graph", "showPath",
    "graphOverrides", "layoutPolicy", "moduleWorkspaces", "nodePositions", "nodeSizes", "presentationPolicy",
    "occurrenceContext", "restoringViewHistory", "scene", "searchResults", "selectedNet",
    "selectedNodeId", "singleWorkspaceIdentity", "sourceIdentity", "timing", "timingBadgeChoices", "timingBadgePositions",
    "useFanoutHubs", "viewHistory", "viewMode", "workspaceArtifactCache"
  ],
  elements: [
    "adjustLayoutButton", "canvas", "coneDepthInput", "exportSvgButton", "faninDepthInput", "fanoutDepthInput",
    "gateSymbolModeSelect", "netlistConnectionModeSelect", "resetLayoutButton", "saveGoldenButton", "saveGoldenDiagnosticsButton"
  ],
  services: [
    "singleViewSession",
    "applyTransform", "browserDownload", "countGraphOverrides", "exitCompareView",
    "hasCompareLayoutOverrides", "logProcess", "renderCompareGraphs", "renderCompareSelection",
    "renderCurrentModuleGraph", "renderDiagnostics", "renderNetSelection", "renderSelection", "renderStats",
    "runViewHistoryTransaction", "selectModule", "setCompareOverrides", "setSelectedNode",
    "setSingleLayoutPolicy", "setSingleOverrides", "setSingleTransform", "setStatus",
    "syncLayoutSpacingControls", "updateViewControls"
  ]
});

function createImportCancellationError(message) {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}
