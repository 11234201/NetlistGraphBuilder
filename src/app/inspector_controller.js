import { getViewportHost } from "../ui/viewport_host.js";
import { renderInspectorStats, renderInspectorDiagnostics, signed, formatGateKinds } from "./inspector_summary.js";
import { missingCellTimingDetails } from "../timing/timing_diagnostics.js";
import { cancelCanvasGestures } from "../ui/canvas_gesture_lifecycle.js";
import { findCompareNode } from "./compareWorkspace.js";
import { findGraphNetEdges } from "../domains/netlist/graph_object_refs.js";
import { getCompareNetCounterpartName } from "../domains/netlist/compare_objects.js";
import { projectConnectionInspection } from "../domains/netlist/connection_inspection.js";
import { renderCompareDiffHighlights, renderCompareSelectionHighlights } from "./compare_selection_highlights.js";
import {
  getTimingBadgeChoices,
  renderTimingPanel,
  bindTimingPanel,
  isTimingBadgePosition,
  updateTimingBadgeChoices
} from "../ui/timingPanel.js";
import { renderEmptySelection, mountObjectDetails } from "../ui/objectDetailsPanel.js";
import { renderAdjustPanel } from "../ui/adjustPanel.js";
import { createInspectorAdjustments } from "./inspector_adjustments.js";
import { getReadableObjectScale } from "../ui/viewport.js";
import { createNetlistAdapterInspection, createNetlistFanoutInspection, createNetlistNetInspection, createNetlistNodeInspection,
  createNetlistPortInspection, findPositionedInspectionNode } from "./netlist_object_inspection.js";
import { retainedSingleNodeSelection } from "./selection_restore.js";
import { DISABLED_DEBUG_EDITING } from "./debug_editing.js";
import { createProviderSourceSnapshotQuery } from "./provider_source_snapshot.js";
import { createProviderSourceInspector, inspectionIdentity } from "./provider_source_inspector.js";
import { createAttributeInspectionLog, createInspectionDetailWarnings, createIntervalQueryReporter } from "./attribute_inspection_log.js";
import { withInspectorParentBindings } from "../domains/netlist/inspector_parent_bindings.js";
import { inspectorOrigin } from "./inspector_connection_scope.js";
import { createInspectionBoundary } from "./inspection_failures.js";

// Legacy workbench adapter. State and elements are restricted ports supplied
// by the composition root; peer actions are explicit, late-bound services.
export function createInspectorController({ state, elements, services, netRouting, refreshAnalysis, inspectAnalysis,
  logCellTiming, readSelection, logBusTrunkInspectionFailure, logConnectionSummaryFailure, logFanoutInspectionFailure,
  logPinSignalsFailure, logAttributesFailure, logIntervalQueryWarning, logAdjustSizeFailure, openProjectedNode, focusOverviewGlue,
  readProviderInspectionScope = () => null, readCompareSource = () => ({ modules: state.design?.modules }),
  readParentTemplates, logParentFailure, selectProviderPeer, logSelectionFailure,
  reportProviderInspectionFailure, debugEditing = DISABLED_DEBUG_EDITING }) {
  const readDetails = () => elements.details;
  const { bindInstanceAdjustPanel, ...adjustActions } = createInspectorAdjustments({
    debugEditing, services, rerenderPreservingView,
    readMode: () => state.calibrationMode,
    readSingleNode: nodeId => state.graph?.nodes.find(node => node.id === nodeId),
    readSingleSize: nodeId => state.nodeSizes.get(nodeId),
    readDetails,
    reportSizeFailure: logAdjustSizeFailure
  });
  const readDisplayGraph = side => side ? state.compare.graphs?.[side] : state.graph;
  const readFullGraph = side => (side ? state.compare.fullGraphs?.[side] : state.fullGraph) || readDisplayGraph(side);
  const readConnectionMode = side => (side ? services.compareViewSessions?.readState?.(side)
    : services.singleViewSession?.readState?.())?.presentationPolicy?.connectionMode;
  const beginAttributes = createAttributeInspectionLog(logAttributesFailure);
  const reportIntervals = createIntervalQueryReporter(logIntervalQueryWarning);
  const inspectionQueries = { beginAttributes, reportIntervals, readGraph: readFullGraph, readDisplayGraph, readHierarchyContext: currentHierarchyInspectionContext };
  function clearCellTarget(side) {
    inspectAnalysis?.(side, null);
    services.updateCellDefinitionControls(null);
  }
  const inspect = createInspectionBoundary({ readGraph: readDisplayGraph, readDetails, report: logSelectionFailure });
  const providerInspection = createProviderSourceInspector({
    query: createProviderSourceSnapshotQuery({ readModules: side => readCompareSource(side).modules,
      readScope: readProviderInspectionScope, readDisplayGraph }),
    readScope: readProviderInspectionScope, readDisplayGraph, readConnectionMode, readDetails,
    beginAttributes, reportIntervals, reportFailure: reportProviderInspectionFailure, openInModule: openProjectedNode,
    onSelect: selectProviderPeer, setStatus: message => services.setStatus(message), onInspection: clearCellTarget
  });
  const selectionQueries = { ...inspectionQueries, readDetails, readOptions: inspectionOptions, onSelection: clearCellTarget };
  const portInspection = createNetlistPortInspection(selectionQueries);
  const renderOrdinaryNetSelection = createNetlistNetInspection({ ...selectionQueries,
    onFocusGlue: focusOverviewGlue, netRouting, logBusTrunkInspectionFailure, logConnectionSummaryFailure });
  const renderNetSelection = (name, side = null) => inspect(side, "net", name, () =>
    providerInspection.renderNet(name, side) || renderOrdinaryNetSelection(name, side));
  const inspectFanout = createNetlistFanoutInspection({ ...inspectionQueries, reportFailure: logFanoutInspectionFailure });
  const inspectAdapter = createNetlistAdapterInspection({ ...inspectionQueries, logBusTrunkInspectionFailure });
  const inspectNode = createNetlistNodeInspection({ ...inspectionQueries, reportFailure: logPinSignalsFailure });

  function renderStats() {
    refreshAnalysis?.();
    renderInspectorStats(state, elements, { readCompareSource, beginAttributes, logSelectionFailure });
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
    const ref = selection.objectRef || services.compareViewSessions.objectRef(selectedSide, kind, name);
    services.compareViewSessions.dispatch(selectedSide, {
      type: "selection.set",
      objectRef: selection.terminalId && ["cell", "expression"].includes(ref?.kind)
        ? { ...ref, terminalId: selection.terminalId } : ref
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
    clearCellTarget(selectedSide);
    mountObjectDetails(elements.details, { kind, attributeState: "not-queried", summary: [["Kind", kind], ["Present", "highlighted on both sides where available"]], connections: [] },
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
    if (kind === "net") return findGraphNetEdges(readFullGraph(side), name).length > 0;
    return Boolean(findCompareNode(state.compare.graphs?.[side], kind, name));
  }

  function getTimingKey(node) {
    return services.getNodeInstance(node) || node?.ref?.name || node?.label || null;
  }

  function renderCompareSelection(side, node) {
    renderSelection(node, side);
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
    return inspect(side, node?.kind, node?.id, () => renderNode(node, side));
  }

  function renderNode(node, side) {
    if (!node) {
      clearCellTarget(side);
      elements.details.className = "details-empty";
      elements.details.innerHTML = renderEmptySelection();
      return;
    }
    if (providerInspection.renderNode(node, side)) return;
    const displayed = readDisplayGraph(side);
    if (displayed?.view?.mode === "cross-hierarchy-path" && node.objectRef) return renderPathNode(node, side);
    const adjustable = findPositionedInspectionNode(displayed, node);
    const selected = readSelection?.(side) ?? null;
    node = portInspection.resolveSource(side, node, selected);
    if (portInspection.renderGroup(side, node, selected)) return;
    inspectAnalysis?.(side, node.id);
    const source = readCompareSource(side);
    const inspection = node.kind === "hub" ? inspectFanout(node, side)
      : node.busAdapter ? inspectAdapter(node, side) : inspectNode(node, side, currentHierarchyInspectionContext(side, source));
    if (!inspection) return;
    services.updateCellDefinitionControls(node.operatorInfo?.origin === "expression" ? null : node);
    const timingKey = getTimingKey(node);
    const timingChoices = getTimingBadgeChoices(node, choicesFor(side), timingKey);
    const missing = missingCellTimingDetails(node, displayed?.timingSummary);
    mountObjectDetails(elements.details, projectConnectionInspection(inspection, { displayGraph: displayed }),
      inspectionOptions(node, side, node.signalSpan, selected, source),
      renderTimingPanel(node, timingChoices, missing) +
      renderAdjustPanel(adjustable, debugEditing.isActive(state.calibrationMode) && Boolean(adjustable)));
    bindSelectionControls(node, missing, adjustable, side, timingKey);
  }

  function renderPathNode(node, side) {
    const ref = node.objectRef;
    clearCellTarget(side);
    const path = [node.hierarchyRootModuleName, ...(ref.occurrencePath || [])].join("/");
    mountObjectDetails(elements.details, { kind: ref.kind, attributeState: "not-queried", summary: [
      ["Type", node.title], ["Module", ref.unitId]
    ], connections: [] }, { ...inspectionOptions(node, side, ref.signalSpan), canonicalName: ref.localId, scope: path,
      onOpenInModule: node.kind === "cell" && (() => openProjectedNode?.(node, side)) });
  }

  const parentFailures = createInspectionDetailWarnings(logParentFailure);
  function currentHierarchyInspectionContext(side = null, source = readCompareSource(side)) {
    if (side && !source.scope) return null;
    const context = side ? { design: { modules: source.modules },
      currentModule: source.modules.find(module => module.name === source.scope.moduleName),
      rootModuleName: source.scope.rootModuleName, occurrencePath: source.scope.occurrencePath }
      : { design: state.design, currentModule: state.currentModule,
        rootModuleName: state.occurrenceContext?.rootModuleName, occurrencePath: state.occurrenceContext?.occurrencePath || [] };
    const graph = readFullGraph(side), key = inspectorOrigin(side, source);
    return withInspectorParentBindings(context, {
      readTemplates: readParentTemplates && (() => readParentTemplates(side)),
      onSuccess: () => parentFailures.recover(graph, key),
      onFailure(error) {
        parentFailures.warn(graph, key, error, {
          operation: "netlist.inspector.parent", code: "netlist.parent-mapping-unavailable", side,
          moduleName: context.currentModule?.name, occurrencePath: context.occurrencePath, outcome: "local connections retained"
        });
      }
    });
  }

  function inspectionOptions(node, side = null, signalSpan = node.signalSpan, selected, source = readCompareSource(side)) {
    const projection = node.objectRef;
    const moduleName = projection?.unitId || source.scope?.moduleName || readFullGraph(side)?.moduleName || (side ? "" : state.currentModule?.name || "");
    const occurrence = source.scope || (side ? null : state.occurrenceContext);
    const occurrencePath = projection ? projection.occurrencePath || [] : node.ref?.occurrencePath || occurrence?.occurrencePath || [];
    const rootModuleName = node.hierarchyRootModuleName || occurrence?.rootModuleName || moduleName;
    const terminalId = projection?.terminalId ?? (selected === undefined ? readSelection?.(side) : selected)?.terminalId;
    const scope = { documentId: source.document?.documentId ?? projection?.documentId,
      sourceRevision: source.scope?.sourceRevision, rootModuleName };
    const ref = { moduleName, occurrencePath, kind: node.kind, canonicalId: node.id, terminalId, signalSpan };
    return {
      identity: inspectionIdentity(scope, side, readConnectionMode(side), ref),
      origin: inspectorOrigin(side, source),
      onListFailure: details => logSelectionFailure?.({ side, objectKind: node.kind, objectId: node.id, ...details }),
      label: node.label,
      canonicalName: node.ref?.instance || node.ref?.name || node.label || node.id,
      scope: `${side ? `${side === "left" ? "A" : "B"} · Compare` : "Single"}${moduleName ? ` · ${moduleName}` : ""}${occurrencePath.length ? ` / ${occurrencePath.join("/")}` : ""}`
    };
  }

  const renderDiagnostics = () => renderInspectorDiagnostics(state, elements.diagnostics);

  const choicesFor = side => side ? state.compare.timingBadgeChoices[side] : state.timingBadgeChoices;

  function refreshTiming(node, side, message) {
    if (side) return services.renderCompareGraphs();
    rerenderPreservingView(node.id);
    services.setStatus(`${node.label}: ${message}`);
  }

  function bindSelectionControls(node, missing, adjustable, side, timingKey) {
    bindTimingPanel(elements.details, {
      onLogCellTiming: () => logCellTiming?.(side, missing),
      onPositionChange: position => updateTimingBadgePosition(node, position, side, timingKey),
      onBadgeToggle: (pin, metric, checked) => updateTimingBadgeChoice(node, pin, metric, checked, side, timingKey),
      onReset: () => {
        if (timingKey) delete choicesFor(side)[timingKey];
        refreshTiming(node, side, "timing badges reset to default");
      }
    });
    bindInstanceAdjustPanel(side, adjustable);
  }

  function updateTimingBadgePosition(node, position, side = null, timingKey = getTimingKey(node)) {
    if (!timingKey || !isTimingBadgePosition(position)) return;
    const positions = side ? state.compare.timingBadgePositions[side] : state.timingBadgePositions;
    positions[timingKey] = position;
    refreshTiming(node, side, `timing badges ${position}`);
  }

  function updateTimingBadgeChoice(node, pin, metric, checked, side = null, timingKey = getTimingKey(node)) {
    if (!timingKey) return;
    const choices = choicesFor(side);
    const current = getTimingBadgeChoices(node, choices, timingKey);
    choices[timingKey] = updateTimingBadgeChoices(current, pin, metric, checked);
    refreshTiming(node, side, `${checked ? "show" : "hide"} ${pin} ${metric}`);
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

  return Object.freeze({
    ...adjustActions, renderStats, signed, formatGateKinds, applyCompareHighlights, refreshCompareSelection,
    selectCompareObject, clearCompareSelection, compareObjectExists, renderCompareSelection, focusCompareSelection,
    renderSelection, renderNetSelection, currentHierarchyInspectionContext, renderDiagnostics,
    updateTimingBadgePosition, updateTimingBadgeChoice, rerenderPreservingView
  });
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
