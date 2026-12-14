import { getViewportHost } from "../ui/viewport_host.js";
import { renderInspectorStats, renderInspectorDiagnostics, signed, formatGateKinds } from "./inspector_summary.js";
import { missingCellTimingDetails } from "../timing/timing_diagnostics.js";
import { cancelCanvasGestures } from "../ui/canvas_gesture_lifecycle.js";
import { findCompareNode } from "./compareWorkspace.js";
import { findGraphNetEdges } from "../domains/netlist/graph_object_refs.js";
import { getCompareNetCounterpartName } from "../domains/netlist/compare_objects.js";
import { inspectNetlistBusAdapter } from "../domains/netlist/netlist_bus_adapter_inspection.js";
import { renderCompareDiffHighlights, renderCompareSelectionHighlights } from "./compare_selection_highlights.js";
import {
  getTimingBadgeChoices,
  renderTimingPanel,
  bindTimingPanel,
  isTimingBadgePosition,
  updateTimingBadgeChoices
} from "../ui/timingPanel.js";
import { renderEmptySelection, renderObjectDetails, bindObjectDetailsPanel } from "../ui/objectDetailsPanel.js";
import { renderAdjustPanel } from "../ui/adjustPanel.js";
import { createInspectorAdjustments } from "./inspector_adjustments.js";
import { getReadableObjectScale } from "../ui/viewport.js";
import { createNetlistFanoutInspection, createNetlistNetInspection, createNetlistNodeInspection,
  createNetlistPortInspection, findPositionedInspectionNode } from "./netlist_object_inspection.js";
import { retainedSingleNodeSelection } from "./selection_restore.js";
import { DISABLED_DEBUG_EDITING } from "./debug_editing.js";
import { createProviderSourceSnapshotQuery } from "./provider_source_snapshot.js";
import { createProviderSourceInspector, inspectionIdentity } from "./provider_source_inspector.js";
import { createAttributeInspectionLog } from "./attribute_inspection_log.js";

// Legacy workbench adapter. State and elements are restricted ports supplied
// by the composition root; peer actions are explicit, late-bound services.
export function createInspectorController({ state, elements, services, netRouting, refreshAnalysis, inspectAnalysis,
  logCellTiming, readSelection, logBusTrunkInspectionFailure, logConnectionSummaryFailure, logFanoutInspectionFailure,
  logPinSignalsFailure, logAttributesFailure, logAdjustSizeFailure, openProjectedNode, focusOverviewGlue,
  readProviderInspectionScope = () => null, readCompareSource = () => ({ modules: state.design?.modules }),
  readProviderInspectionModules = side => readCompareSource(side).modules,
  reportProviderInspectionFailure, debugEditing = DISABLED_DEBUG_EDITING }) {
  const { bindInstanceAdjustPanel, ...adjustActions } = createInspectorAdjustments({
    debugEditing, services, rerenderPreservingView,
    readMode: () => state.calibrationMode,
    readSingleNode: nodeId => state.graph?.nodes.find(node => node.id === nodeId),
    readSingleSize: nodeId => state.nodeSizes.get(nodeId),
    readDetails: () => elements.details,
    reportSizeFailure: logAdjustSizeFailure
  });
  const readFullGraph = (side) => side ? state.compare.fullGraphs[side] || state.compare.graphs[side] : state.fullGraph || state.graph;
  const readDisplayGraph = (side) => side ? state.compare.graphs[side] : state.graph;
  const readConnectionMode = side => (side ? services.compareViewSessions?.readState?.(side)
    : services.singleViewSession?.readState?.())?.presentationPolicy?.connectionMode;
  const beginAttributes = createAttributeInspectionLog(logAttributesFailure);
  const providerInspection = createProviderSourceInspector({
    query: createProviderSourceSnapshotQuery({ readModules: readProviderInspectionModules, readScope: readProviderInspectionScope, readDisplayGraph }),
    readScope: readProviderInspectionScope, readDisplayGraph, readConnectionMode, readDetails: () => elements.details,
    beginAttributes, reportFailure: reportProviderInspectionFailure, openInModule: openProjectedNode,
    onInspection: side => { inspectAnalysis?.(side, null); services.updateCellDefinitionControls(null); }
  });
  const portInspection = createNetlistPortInspection({ beginAttributes, readSelection, readGraph: readFullGraph, inspectAnalysis, readDetails: () => elements.details,
    readHierarchyContext: currentHierarchyInspectionContext, readOptions: inspectionOptions,
    updateCellDefinitionControls: (node) => services.updateCellDefinitionControls(node) });
  const renderOrdinaryNetSelection = createNetlistNetInspection({ beginAttributes, readGraph: readFullGraph, readDisplayGraph,
    readDetails: () => elements.details, readOptions: inspectionOptions, readHierarchyContext: currentHierarchyInspectionContext,
    onFocusGlue: focusOverviewGlue,
    onSelection: (side) => {
      inspectAnalysis?.(side, null);
      services.updateCellDefinitionControls(null);
    },
    netRouting, logBusTrunkInspectionFailure, logConnectionSummaryFailure });
  const renderNetSelection = (name, side = null) => providerInspection.renderNet(name, side) || renderOrdinaryNetSelection(name, side);
  const inspectFanout = createNetlistFanoutInspection({ beginAttributes, readGraph: readFullGraph, readDisplayGraph,
    readHierarchyContext: currentHierarchyInspectionContext, reportFailure: logFanoutInspectionFailure });
  const inspectNode = createNetlistNodeInspection({ beginAttributes, readGraph: readFullGraph,
    readHierarchyContext: currentHierarchyInspectionContext, reportFailure: logPinSignalsFailure });
  const inspectSelectedNode = (node, side = null) => node?.kind === "hub"
    ? inspectFanout(node, side) : inspectNetlistBusAdapter(readDisplayGraph(side), node) || inspectNode(node, side);

  function renderStats() {
    refreshAnalysis?.();
    renderInspectorStats(state, elements, { readCompareSource, beginAttributes });
  }

  function applyCompareHighlights(previousGraphs) {
    if (previousGraphs) {
      const { graphs, selectedSide } = state.compare;
      for (const side of ["left", "right"]) services.compareViewSessions.refreshNavigation(side, graphs[side], previousGraphs[side]);
      if (selectedSide && !state.compare.selectedSide) services.updateViewControls();
    }
    if (!state.compare.analysis) return;
    renderCompareDiffHighlights({ compare: state.compare, elements });
    refreshCompareSelection();
  }

  function updateCompareSelectionHighlights() {
    renderCompareSelectionHighlights({compare:state.compare,elements,
      readSelection:side => services.compareViewSessions.readState(side).selectedObjectRef});
  }

  function selectCompareObject(kind, name, focus = true, selectedSide = state.compare.selectedSide, shouldRecord = true, selection = {}) {
    if (!selectedSide) return;
    services.compareViewSessions.dispatch(selectedSide, {
      type: "selection.set",
      objectRef: selection.objectRef || services.compareViewSessions.objectRef(selectedSide, kind, name)
    });
    services.updateViewControls();
    if (focus) focusCompareSelection(kind, name, selection.localOnly);
    refreshCompareSelection();
    if (shouldRecord) services.commitViewHistory();
  }

  function refreshCompareSelection() {
    updateCompareSelectionHighlights();
    const {selectedKind:kind, selectedName:name, selectedSide} = state.compare;
    if (!selectedSide || !name) return renderSelection(null);
    if (kind === "net") {
      renderNetSelection(name, selectedSide);
      return;
    }
    const node = findCompareNode(state.compare.graphs[selectedSide], kind, name);
    if (node) {
      renderCompareSelection(selectedSide, node);
      return;
    }
    services.updateCellDefinitionControls(null);
    elements.details.className = "details-block";
    elements.details.innerHTML = renderObjectDetails({ kind, attributeState: "not-queried", summary: [["Kind", kind], ["Present", "highlighted on both sides where available"]], connections: [] },
      inspectionOptions({ kind, id: name, label: name }, selectedSide));
  }

  function clearCompareSelection(targetSide) {
    for (const side of targetSide ? [targetSide] : ["left", "right"]) {
      services.compareViewSessions.dispatch(side, { type: "selection.clear" });
    }
    if (targetSide) {
      updateCompareSelectionHighlights();
      services.updateViewControls();
      if (!state.compare.selectedSide) renderSelection(null);
      services.commitViewHistory();
    }
  }

  function compareObjectExists(side, kind, name) {
    if (kind === "net") return findGraphNetEdges(state.compare.fullGraphs?.[side] || state.compare.graphs?.[side], name).length > 0;
    return Boolean(findCompareNode(state.compare.graphs?.[side], kind, name));
  }

  function getTimingKey(node) {
    return services.getNodeInstance(node) || node?.ref?.name || node?.label || null;
  }

  function renderCompareSelection(side, node) {
    renderSelection(node, side);
  }

  function bindCompareSelectionControls(side, node, missing, adjustable) {
    const timingKey = getTimingKey(node);
    bindTimingPanel(elements.details, {
      onLogCellTiming: () => logCellTiming?.(side, missing),
      onPositionChange: (position) => {
        if (!timingKey || !isTimingBadgePosition(position)) return;
        state.compare.timingBadgePositions[side][timingKey] = position;
        services.renderCompareGraphs();
      },
      onBadgeToggle: (pin, metric, checked) => {
        if (!timingKey) return;
        const current = getTimingBadgeChoices(node, state.compare.timingBadgeChoices[side], timingKey);
        state.compare.timingBadgeChoices[side][timingKey] = updateTimingBadgeChoices(current, pin, metric, checked);
        services.renderCompareGraphs();
      },
      onReset: () => {
        if (timingKey) delete state.compare.timingBadgeChoices[side][timingKey];
        services.renderCompareGraphs();
      }
    });
    bindInstanceAdjustPanel(side, adjustable);
  }
  function focusCompareSelection(kind, name, localOnly = false) {
    const selectedSide = state.compare.selectedSide;
    const sides = state.compare.selectionSynchronized && !localOnly ? ["left", "right"] : [selectedSide];
    const sourceGraph = state.compare.graphs[selectedSide];
    for (const side of sides) {
      const graph = state.compare.graphs[side];
      const mount = side === "left" ? elements.leftMount : elements.rightMount;
      const host = getViewportHost(mount);
      const viewBox = host?.getContentBounds(), viewport = host?.getViewportRect();
      const node = kind === "net" ? null : findCompareNode(graph, kind, name);
      const netName = kind === "net" ? (side === selectedSide ? name : getCompareNetCounterpartName(sourceGraph, graph, name)) : null;
      const edgePoint = netName ? services.getEdgeCenter(findGraphNetEdges(graph, netName)[0]) : null;
      if ((!node && !edgePoint) || !viewBox || !viewport) continue;
      cancelCanvasGestures(mount);
      const objectWidth = node?.width || 100;
      const point = edgePoint || {
        x: node.x + node.width / 2,
        y: node.y + node.height / 2
      };
      const scale = getReadableObjectScale({
        viewBoxWidth: viewBox.width,
        viewportWidth: viewport.width,
        viewBoxHeight: viewBox.height,
        viewportHeight: viewport.height,
        objectWidth,
        currentScale: state.compare.transforms[side].scale
      });
      services.setCompareTransform(side, {
        x: (viewBox.x ?? 0) + viewBox.width / 2 - point.x * scale,
        y: (viewBox.y ?? 0) + viewBox.height / 2 - point.y * scale,
        scale
      }, false);
    }
    services.applyCompareTransforms();
  }

  function renderSelection(node, side = null) {
    if (providerInspection.renderNode(node, side) || renderPathNode(node, side)) return;
    const displayed = readDisplayGraph(side);
    const adjustable = findPositionedInspectionNode(displayed, node);
    if (node) node = portInspection.resolveSource(side, node);
    if (node && portInspection.renderGroup(side, node)) return;
    inspectAnalysis?.(side, node?.id);
    if (!node) {
      services.updateCellDefinitionControls(null);
      elements.details.className = "details-empty";
      elements.details.innerHTML = renderEmptySelection();
      return;
    }

    const inspection = inspectSelectedNode(node, side);
    if (!inspection) return;
    services.updateCellDefinitionControls(node);
    const choices = side ? state.compare.timingBadgeChoices[side] : state.timingBadgeChoices;
    const timingChoices = getTimingBadgeChoices(node, choices, getTimingKey(node));
    const missing = missingCellTimingDetails(node, displayed?.timingSummary);
    elements.details.className = "details-block";
    elements.details.innerHTML = renderObjectDetails(inspection, inspectionOptions(node, side)) +
      renderTimingPanel(node, timingChoices, missing) +
      renderAdjustPanel(adjustable, debugEditing.isActive(state.calibrationMode) && Boolean(adjustable));
    bindObjectDetailsPanel(elements.details, inspection);
    if (side) bindCompareSelectionControls(side, node, missing, adjustable);
    else bindSelectionControls(node, missing, adjustable);
  }

  function renderPathNode(node, side) {
    if (readDisplayGraph(side)?.view?.mode !== "cross-hierarchy-path" || !node?.objectRef) return false;
    const ref = node.objectRef;
    services.updateCellDefinitionControls(null);
    inspectAnalysis?.(side, null);
    const path = [node.hierarchyRootModuleName, ...(ref.occurrencePath || [])].join("/");
    elements.details.className = "details-block";
    elements.details.innerHTML = renderObjectDetails({ kind: ref.kind, attributeState: "not-queried", summary: [
      ["Type", node.title], ["Module", ref.unitId]
    ], connections: [] }, { ...inspectionOptions(node, side, ref.signalSpan), canonicalName: ref.localId, scope: path }) +
      (node.kind === "cell" ? '<button type="button" data-inspector-action="open-in-module">Open in module</button>' : "");
    elements.details.querySelector('[data-inspector-action="open-in-module"]')
      ?.addEventListener("click", () => openProjectedNode?.(node, side));
    return true;
  }

  function currentHierarchyInspectionContext(side = null) {
    if (side) {
      const source = readCompareSource(side);
      if (!source.scope) return null;
      return { design: { modules: source.modules }, currentModule: source.modules.find(module => module.name === source.scope.moduleName),
        rootModuleName: source.scope.rootModuleName, occurrencePath: source.scope.occurrencePath };
    }
    return {
      design: state.design,
      currentModule: state.currentModule,
      rootModuleName: state.occurrenceContext?.rootModuleName,
      occurrencePath: state.occurrenceContext?.occurrencePath || []
    };
  }

  function inspectionOptions(node, side = null, signalSpan = node.signalSpan) {
    const source = readCompareSource(side);
    const graph = side ? state.compare.fullGraphs?.[side] || state.compare.graphs?.[side] : state.fullGraph || state.graph;
    const projection = node.objectRef;
    const moduleName = projection?.unitId || source.scope?.moduleName || graph?.moduleName || (side ? "" : state.currentModule?.name || "");
    const occurrence = source.scope || (side ? null : state.occurrenceContext);
    const occurrencePath = projection ? projection.occurrencePath || [] : node.ref?.occurrencePath || occurrence?.occurrencePath || [];
    const rootModuleName = node.hierarchyRootModuleName || occurrence?.rootModuleName || moduleName;
    const terminalId = projection?.terminalId ?? readSelection?.(side)?.terminalId;
    const scope = { documentId: source.document?.documentId ?? projection?.documentId,
      sourceRevision: source.scope?.sourceRevision, rootModuleName };
    const ref = { moduleName, occurrencePath, kind: node.kind, canonicalId: node.id, terminalId, signalSpan };
    return {
      deferLists: true,
      identity: inspectionIdentity(scope, side, readConnectionMode(side), ref),
      label: node.label,
      canonicalName: node.ref?.instance || node.ref?.name || node.label || node.id,
      scope: `${side ? `${side === "left" ? "A" : "B"} · Compare` : "Single"}${moduleName ? ` · ${moduleName}` : ""}${occurrencePath.length ? ` / ${occurrencePath.join("/")}` : ""}`
    };
  }

  const renderDiagnostics = () => renderInspectorDiagnostics(state, elements.diagnostics);

  function bindSelectionControls(node, missing, adjustable) {
    const timingKey = getTimingKey(node);
    bindTimingPanel(elements.details, {
      onLogCellTiming: () => logCellTiming?.(null, missing),
      onPositionChange: (position) => updateTimingBadgePosition(node, position),
      onBadgeToggle: (pin, metric, checked) =>
        updateTimingBadgeChoice(node, pin, metric, checked),
      onReset: () => {
        if (timingKey) {
          delete state.timingBadgeChoices[timingKey];
        }
        rerenderPreservingView(node.id);
        services.setStatus(`${node.label}: timing badges reset to default`);
      }
    });

    bindInstanceAdjustPanel(null, adjustable);
  }

  function updateTimingBadgePosition(node, position) {
    const timingKey = getTimingKey(node);
    if (!timingKey || !isTimingBadgePosition(position)) {
      return;
    }
    state.timingBadgePositions[timingKey] = position;
    rerenderPreservingView(node.id);
    services.setStatus(`${node.label}: timing badges ${position}`);
  }

  function updateTimingBadgeChoice(node, pin, metric, checked) {
    const timingKey = getTimingKey(node);
    if (!timingKey) {
      return;
    }
    const choices = getTimingBadgeChoices(node, state.timingBadgeChoices, timingKey);
    state.timingBadgeChoices[timingKey] = updateTimingBadgeChoices(choices, pin, metric, checked);
    rerenderPreservingView(node.id);
    services.setStatus(`${node.label}: ${checked ? "show" : "hide"} ${pin} ${metric}`);
  }

  function rerenderPreservingView(selectedNodeId, options = {}) {
    const select = () => {
      services.setSelectedNode(selectedNodeId, undefined, retainedSingleNodeSelection(
        services.singleViewSession, state.fullGraph, state.graph, selectedNodeId));
      services.applyTransform();
    };
    if (options.viewCandidate) return services.renderCurrentModuleGraph({ ...options, onRendered(graph) {
      select();
      options.onRendered?.(graph);
    } });
    services.renderCurrentModuleGraph(options);
    select();
  }

  return Object.freeze({ ...adjustActions, renderStats, signed, formatGateKinds, applyCompareHighlights, refreshCompareSelection, selectCompareObject, clearCompareSelection, compareObjectExists, renderCompareSelection, bindCompareSelectionControls, focusCompareSelection, renderSelection, renderNetSelection, currentHierarchyInspectionContext, renderDiagnostics, bindSelectionControls, updateTimingBadgePosition, updateTimingBadgeChoice, rerenderPreservingView });
}

export const inspectorPorts = Object.freeze({
  state: [
    "calibrationMode", "compare", "currentModule", "design", "fullGraph", "graph", "nodeSizes",
    "occurrenceContext", "timing", "timingBadgeChoices", "timingBadgePositions"
  ],
  elements: [
    "compareMount", "details", "diagnostics", "leftMount", "moduleAttributes", "rightMount", "stats"
  ],
  services: [
    "applyCompareTransforms", "applyTransform", "clamp", "compareViewSessions",
    "getEdgeCenter", "getNodeInstance", "isEditableNodeProperty", "commitViewHistory",
    "renderCompareGraphs", "renderCurrentModuleGraph", "setCompareTransform", "setSelectedNode",
    "setStatus", "singleViewSession", "updateCellDefinitionControls", "updateCompareOverrides",
    "updateSingleOverrides", "updateViewControls"
  ]
});
