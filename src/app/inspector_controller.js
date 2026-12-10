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
import { inspectGraphNode } from "../analysis/graphInspector.js";
import { renderAdjustPanel, bindAdjustPanel } from "../ui/adjustPanel.js";
import { getReadableObjectScale } from "../ui/viewport.js";
import { createNetlistNetInspection, createNetlistPortInspection, findPositionedInspectionNode } from "./netlist_object_inspection.js";
import { retainedSingleNodeSelection } from "./selection_restore.js";
import { DISABLED_DEBUG_EDITING } from "./debug_editing.js";

// Legacy workbench adapter. State and elements are restricted ports supplied
// by the composition root; peer actions are explicit, late-bound services.
export function createInspectorController({ state, elements, services, netRouting, refreshAnalysis, inspectAnalysis,
  logCellTiming, readSelection, logBusTrunkInspectionFailure, logConnectionSummaryFailure, openProjectedNode, focusOverviewGlue, debugEditing = DISABLED_DEBUG_EDITING }) {
  const readFullGraph = (side) => side ? state.compare.fullGraphs[side] || state.compare.graphs[side] : state.fullGraph || state.graph;
  const readDisplayGraph = (side) => side ? state.compare.graphs[side] : state.graph;
  const portInspection = createNetlistPortInspection({ readSelection, readGraph: readFullGraph, inspectAnalysis, readDetails: () => elements.details,
    readHierarchyContext: currentHierarchyInspectionContext, readOptions: inspectionOptions,
    updateCellDefinitionControls: (node) => services.updateCellDefinitionControls(node) });
  const renderNetSelection = createNetlistNetInspection({ readGraph: readFullGraph, readDisplayGraph,
    readDetails: () => elements.details, readOptions: inspectionOptions, readHierarchyContext: currentHierarchyInspectionContext,
    onFocusGlue: focusOverviewGlue,
    onSelection: (side) => {
      inspectAnalysis?.(side, null);
      services.updateCellDefinitionControls(null);
    },
    netRouting, logBusTrunkInspectionFailure, logConnectionSummaryFailure });
  const inspectSelectedNode = (node, side = null) => inspectNetlistBusAdapter(readDisplayGraph(side), node) ||
    inspectGraphNode(readFullGraph(side), node, { hierarchyContext: side ? null : currentHierarchyInspectionContext() });

  function renderStats() {
    refreshAnalysis?.();
    renderInspectorStats(state, elements);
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
    elements.details.className = "details-block";
    elements.details.innerHTML = renderObjectDetails({ kind, summary: [["Kind", kind], ["Present", "highlighted on both sides where available"]], connections: [] },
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
    if (renderPathNode(node, side)) return;
    const adjustable = findPositionedInspectionNode(readDisplayGraph(side), node);
    node = portInspection.resolveSource(side, node);
    if (portInspection.renderGroup(side, node)) return;
    inspectAnalysis?.(side, node?.id);
    elements.details.className = "details-block";
    const timingKey = getTimingKey(node);
    const choices = getTimingBadgeChoices(node, state.compare.timingBadgeChoices[side], timingKey);
    const inspection = inspectSelectedNode(node, side);
    const missing = missingCellTimingDetails(node, state.compare.graphs[side]?.timingSummary);
    elements.details.innerHTML = `${renderObjectDetails(inspection, inspectionOptions(node, side))}${renderTimingPanel(node, choices, missing)}${renderAdjustPanel(adjustable, debugEditing.isActive(state.calibrationMode) && Boolean(adjustable))}`;
    bindObjectDetailsPanel(elements.details, inspection);
    bindCompareSelectionControls(side, node, missing, adjustable);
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
    if (adjustable) bindAdjustPanel(elements.details, adjustable, debugEditing.isActive(state.calibrationMode), compareAdjustHandlers(side, adjustable));
  }
  function compareAdjustHandlers(side,node) {
    const instance = services.getNodeInstance(node);
    return debugEditing.guardHandlers(() => state.calibrationMode, {
      onSizeChange: (size) => {
        services.updateCompareOverrides(side, (overrides) => overrides.nodeSizes.set(node.id, {
          width: services.clamp(Number(size.width), 24, 420),
          height: services.clamp(Number(size.height), 12, 260)
        }));
        services.renderCompareGraphs();
      },
      onResetSize: () => {
        services.updateCompareOverrides(side, (overrides) => overrides.nodeSizes.delete(node.id));
        services.renderCompareGraphs();
      },
      onPropertyChange: (property, value) => {
        if (!services.isEditableNodeProperty(property)) return;
        const trimmed = String(value ?? "").trim();
        services.updateCompareOverrides(side, (snapshot) => {
          const overrides = snapshot.graphOverrides.nodeProperties;
          overrides[node.id] ||= {};
          if (trimmed) overrides[node.id][property] = trimmed;
          else delete overrides[node.id][property];
          if (Object.keys(overrides[node.id]).length === 0) delete overrides[node.id];
        });
        services.renderCompareGraphs();
      },
      onResetProperties: () => {
        services.updateCompareOverrides(side, (overrides) => delete overrides.graphOverrides.nodeProperties[node.id]);
        services.renderCompareGraphs();
      },
      onPinDirectionChange: (pin, direction) => {
        if (!instance) return;
        services.updateCompareOverrides(side, (overrides) => {
          const pins = overrides.graphOverrides.cellPinDirections[instance] ||= {};
          pins[pin] = direction;
        });
        services.renderCompareGraphs();
      },
      onResetPinDirections: () => {
        if (instance) services.updateCompareOverrides(side, (overrides) => delete overrides.graphOverrides.cellPinDirections[instance]);
        services.renderCompareGraphs();
      }
    });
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

  function renderSelection(node) {
    if (renderPathNode(node, null)) return;
    const adjustable = findPositionedInspectionNode(readDisplayGraph(null), node);
    if (node) node = portInspection.resolveSource(null, node);
    if (node && portInspection.renderGroup(null, node)) return;
    inspectAnalysis?.(null, node?.id);
    if (!node) {
      services.updateCellDefinitionControls(null);
      elements.details.className = "details-empty";
      elements.details.innerHTML = renderEmptySelection();
      return;
    }

    services.updateCellDefinitionControls(node.operatorInfo?.origin === "expression" ? null : node);

    elements.details.className = "details-block";
    const timingKey = getTimingKey(node);
    const timingChoices = getTimingBadgeChoices(node, state.timingBadgeChoices, timingKey);
    const inspection = inspectSelectedNode(node);
    const missing = missingCellTimingDetails(node, state.graph?.timingSummary);
    elements.details.innerHTML = `${renderObjectDetails(inspection, inspectionOptions(node))}${renderTimingPanel(node, timingChoices, missing)}${renderAdjustPanel(adjustable, debugEditing.isActive(state.calibrationMode) && Boolean(adjustable))}`;
    bindObjectDetailsPanel(elements.details, inspection);
    bindSelectionControls(node, missing, adjustable);
  }

  function renderPathNode(node, side) {
    if (readDisplayGraph(side)?.view?.mode !== "cross-hierarchy-path" || !node?.objectRef) return false;
    const ref = node.objectRef;
    services.updateCellDefinitionControls(null);
    inspectAnalysis?.(side, null);
    const path = [node.hierarchyRootModuleName, ...(ref.occurrencePath || [])].join("/");
    elements.details.className = "details-block";
    elements.details.innerHTML = renderObjectDetails({ kind: ref.kind, summary: [
      ["Type", node.title], ["Module", ref.unitId], ["Occurrence", path]
    ], connections: [] }, { label: node.label, canonicalName: ref.localId, scope: path }) +
      (node.kind === "cell" ? '<button type="button" data-inspector-action="open-in-module">Open in module</button>' : "");
    elements.details.querySelector('[data-inspector-action="open-in-module"]')
      ?.addEventListener("click", () => openProjectedNode?.(node, side));
    return true;
  }

  function currentHierarchyInspectionContext() {
    return {
      design: state.design,
      currentModule: state.currentModule,
      rootModuleName: state.occurrenceContext?.rootModuleName,
      occurrencePath: state.occurrenceContext?.occurrencePath || []
    };
  }

  function inspectionOptions(node, side = null) {
    const graph = side ? state.compare.fullGraphs?.[side] || state.compare.graphs?.[side] : state.fullGraph || state.graph;
    const moduleName = graph?.moduleName || state.currentModule?.name || "";
    const occurrencePath = node.ref?.occurrencePath || (side ? [] : state.occurrenceContext?.occurrencePath || []);
    return {
      identity: JSON.stringify([side || "single", moduleName, occurrencePath, node.kind, node.id]),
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

    if (adjustable) bindAdjustPanel(elements.details, adjustable, debugEditing.isActive(state.calibrationMode), singleAdjustHandlers(adjustable));
  }
  function singleAdjustHandlers(node) {
    const instance = services.getNodeInstance(node);
    return debugEditing.guardHandlers(() => state.calibrationMode, {
      onSizeChange: (size) => updateNodeSize(node.id, size),
      onResetSize: () => {
        services.updateSingleOverrides((overrides) => overrides.nodeSizes.delete(node.id));
        rerenderPreservingView(node.id);
        services.setStatus(`${node.label}: size reset`);
      },
      onPropertyChange: (property, value) => updateNodeProperty(node.id, property, value),
      onResetProperties: () => {
        services.updateSingleOverrides((overrides) => delete overrides.graphOverrides.nodeProperties[node.id]);
        rerenderPreservingView(node.id);
        services.setStatus(`${node.label}: properties reset`);
      },
      onPinDirectionChange: (pin, direction) => updateCellPinDirection(node, pin, direction),
      onResetPinDirections: () => {
        if (instance) {
          services.updateSingleOverrides((overrides) => delete overrides.graphOverrides.cellPinDirections[instance]);
        }
        rerenderPreservingView(node.id);
        services.setStatus(`${node.label}: pin directions reset`);
      }
    });
  }

  function editNodeOverride(side, node, operation, ...args) {
    const handlers = side ? compareAdjustHandlers(side,node) : singleAdjustHandlers(node);
    return handlers[operation](...args);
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

  function updateNodeSize(nodeId, size) {
    if (!debugEditing.isActive(state.calibrationMode)) return;
    const node = state.graph?.nodes.find((item) => item.id === nodeId);
    if (!node) {
      return;
    }

    const nextSize = {
      width: services.clamp(Number(size.width), 24, 420),
      height: services.clamp(Number(size.height), 12, 260)
    };
    const previous = state.nodeSizes.get(nodeId);
    if (previous?.width === nextSize.width && previous?.height === nextSize.height) {
      return;
    }

    services.updateSingleOverrides((overrides) => overrides.nodeSizes.set(nodeId, nextSize));
    rerenderPreservingView(nodeId);
    services.setStatus(`${node.label}: width=${nextSize.width}, height=${nextSize.height}`);
  }

  function updateNodeProperty(nodeId, property, value) {
    if (!debugEditing.isActive(state.calibrationMode)) return;
    const node = state.graph?.nodes.find((item) => item.id === nodeId);
    if (!node || !services.isEditableNodeProperty(property)) {
      return;
    }
    const trimmed = String(value ?? "").trim();
    services.updateSingleOverrides((overrides) => {
      const properties = overrides.graphOverrides.nodeProperties[nodeId] ||= {};
      if (trimmed === "") delete properties[property];
      else properties[property] = trimmed;
      if (Object.keys(properties).length === 0) delete overrides.graphOverrides.nodeProperties[nodeId];
    });
    rerenderPreservingView(nodeId);
    services.setStatus(`${node.label}: ${property} updated`);
  }

  function updateCellPinDirection(node, pinName, direction) {
    if (!debugEditing.isActive(state.calibrationMode)) return;
    const instance = services.getNodeInstance(node);
    if (!instance || (direction !== "input" && direction !== "output")) {
      return;
    }
    services.updateSingleOverrides((overrides) => {
      const pins = overrides.graphOverrides.cellPinDirections[instance] ||= {};
      pins[pinName] = direction;
    });
    rerenderPreservingView(node.id);
    services.setStatus(`${node.label}.${pinName}: ${direction}`);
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
    const previousTransform = { ...state.transform };
    services.renderCurrentModuleGraph(options);
    services.setSingleTransform(previousTransform);
    services.setSelectedNode(selectedNodeId, undefined, retainedSingleNodeSelection(
      services.singleViewSession, state.fullGraph, state.graph, selectedNodeId));
    services.applyTransform();
  }

  return Object.freeze({ editNodeOverride, renderStats, signed, formatGateKinds, applyCompareHighlights, refreshCompareSelection, selectCompareObject, clearCompareSelection, compareObjectExists, renderCompareSelection, bindCompareSelectionControls, focusCompareSelection, renderSelection, renderNetSelection, currentHierarchyInspectionContext, renderDiagnostics, bindSelectionControls, updateTimingBadgePosition, updateNodeSize, updateNodeProperty, updateCellPinDirection, updateTimingBadgeChoice, rerenderPreservingView });
}

export const inspectorPorts = Object.freeze({
  state: [
    "calibrationMode", "compare", "currentModule", "design", "fullGraph", "graph", "nodeSizes",
    "occurrenceContext", "timing", "timingBadgeChoices", "timingBadgePositions", "transform"
  ],
  elements: [
    "compareMount", "details", "diagnostics", "leftMount", "moduleAttributes", "rightMount", "stats"
  ],
  services: [
    "applyCompareTransforms", "applyTransform", "clamp", "compareViewSessions",
    "getEdgeCenter", "getNodeInstance", "isEditableNodeProperty", "commitViewHistory",
    "renderCompareGraphs", "renderCurrentModuleGraph", "setCompareTransform", "setSelectedNode",
    "setSingleTransform", "setStatus", "singleViewSession", "updateCellDefinitionControls", "updateCompareOverrides",
    "updateSingleOverrides", "updateViewControls"
  ]
});
