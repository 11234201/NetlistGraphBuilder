import { getViewportHost } from "../ui/viewport_host.js";
import { findCompareNode } from "./compareWorkspace.js";
import { getFocusedObjectTransform, getAdaptiveMaxScale } from "../ui/viewport.js";
import { navigateFocusedView } from "./navigation_focus.js";
import { cancelCanvasGestures } from "../ui/canvas_gesture_lifecycle.js";
import { findModuleByName } from "./design_source_identity.js";
import { findExpressionNode } from "../domains/netlist/expression_objects.js";
import { getCompareNetCounterpartName } from "../domains/netlist/compare_objects.js";
import { findGraphNetEdges, sameOccurrencePath } from "../domains/netlist/graph_object_refs.js";
import { canZoomCompareSelection, isBusAdapter } from "./focused_root_context.js";
import { readErrorField } from "../foundation/log_details.js";

// Legacy workbench adapter. State and elements are restricted ports supplied
// by the composition root; peer actions are explicit, late-bound services.
export function createFocusNavigationController({ state, elements, services, activity, logSelectionZoomFailure,
  readAnalysisTarget = () => null }) {
  function focusSelectedCell({ objectOnly = false } = {}) {
    const result = objectOnly ? null : readAnalysisTarget();
    if (result) {
      return zoomSelection(result.side, { resultId: result.resultId, viewScopeId: result.viewScopeId }, () => result.locate());
    }
    if (state.compare.active) {
      zoomToCompareSelection();
      return;
    }
    if (state.selectedNet) {
      const edge = findGraphNetEdges(state.graph, state.selectedNet)[0];
      if (edge) {
        focusPositionedEdge(edge, elements.mount, state.transform, services.setSingleTransform);
        services.applyTransform();
        services.setStatus(`Focused net ${state.selectedNet}`);
        services.recordViewHistory();
      }
      return;
    }
    const selectedNodeId = state.selectedNodeId;
    const positioned = state.graph?.nodes.find((node) => node.id === selectedNodeId);
    const fullNode = state.fullGraph?.nodes.find((node) => node.id === selectedNodeId && node.kind === "cell");
    if (positioned && (fullNode || isBusAdapter(positioned) || positioned.objectRef && state.graph.view?.mode === "cross-hierarchy-path")) {
      zoomSelectedNode(positioned, null, elements.mount, state.transform, services.setSingleTransform);
      services.applyTransform();
      services.setStatus(`Focused ${fullNode?.label || positioned.label}`);
      services.recordViewHistory();
      return;
    }
    if (!fullNode) return;

    const requestId = ++state.selectionFocusRequestId;
    return navigateFocusedView(activity, services, state.fullGraph, {
      command: { type: "focus.set", objectRef: services.singleViewSession.objectRefForNode(fullNode) },
      dispatch: (command) => services.singleViewSession.dispatch(command),
      readGraph: () => state.graph,
      isReady: () => services.singleViewSession.isWorkspaceReady(),
      resetViewport: () => {},
      rebuild: (options) => services.renderCurrentModuleGraph(options),
      onRendered: (graph) => {
        if (requestId !== state.selectionFocusRequestId || state.selectedNodeId !== selectedNodeId) return;
        const node = graph.nodes.find((item) => item.id === selectedNodeId);
        if (!node) return;
        focusPositionedCell(node, elements.mount, state.transform, services.setSingleTransform);
        services.setSelectedNode(selectedNodeId, false);
        services.applyTransform();
        services.recordViewHistory();
        services.setStatus(`Focused ${node.label} in a new neighborhood`);
      }
    });
  }

  function selectStartupModule(moduleName, { signal } = {}) {
    if (signal?.aborted) return Promise.reject(cancelledFocus());
    const module = findModuleByName(state.design?.modules, moduleName);
    if (!module) return Promise.reject(new Error(`Startup module not found: ${moduleName}`));
    if (state.currentModule?.name === module.name) return Promise.resolve();
    return new Promise((resolve, reject) => services.selectModule(module.name, {
      signal, onRendered: resolve, onCancelled: () => reject(cancelledFocus()), onFailed: reject
    }));
  }

  function focusStartupCell(value, options) {
    return focusStartupCells([value], options);
  }

  function focusStartupCells(values, { signal } = {}) {
    if (signal?.aborted) return Promise.reject(cancelledFocus());
    const focusTargets = (Array.isArray(values) ? values : [values]).map(normalizeStartupFocusTarget);
    const occurrenceTarget = focusTargets.find((target) => target.occurrencePath?.length);
    if (occurrenceTarget && !sameOccurrencePath(state.occurrenceContext?.occurrencePath ?? [], occurrenceTarget.occurrencePath)) {
      return new Promise((resolve, reject) => {
        services.selectModule(state.currentModule.name, {
          signal,
          rootModuleName: occurrenceTarget.rootModuleName,
          occurrencePath: occurrenceTarget.occurrencePath,
          onRendered: () => focusStartupCells(values, { signal }).then(resolve, reject),
          onCancelled: () => reject(cancelledFocus()), onFailed: reject
        });
      });
    }
    const nodes = focusTargets.map((target) => {
      if (target.kind === "expression") return findExpressionNode(state.fullGraph, { kind: "expression", localId: target.localId, occurrencePath: target.occurrencePath });
      if (target.kind !== "cell") return null;
      const focus = target.localId.replace(/^cell:/, "");
      return state.fullGraph?.nodes.find((item) => {
        if (item.kind !== "cell") return false;
        if (!sameOccurrencePath(item.ref?.occurrencePath ?? [], target.occurrencePath)) return false;
        return [item.id, item.id.replace(/^cell:/, ""), item.label, item.ref?.instance, item.ref?.instanceDisplayName]
          .includes(target.localId) || item.ref?.instance === focus;
      });
    });
    const missingIndex = focusTargets.findIndex((target, index) => {
      if (target.kind === "net") {
        return !state.fullGraph?.edges?.some((edge) => edge.net === target.localId);
      }
      return !nodes[index];
    });
    if (missingIndex >= 0) {
      return Promise.reject(new Error(`Startup focus cell not found: ${focusTargets[missingIndex].localId}`));
    }
    const objectRefs = focusTargets.map((target, index) => target.kind === "net"
      ? services.singleViewSession.objectRefForNet(target.localId)
      : services.singleViewSession.objectRefForNode(nodes[index]));
    const activeObjectRef = objectRefs[0] || null;
    const firstNodeId = nodes[0]?.id || null;
    return new Promise((resolve, reject) => {
      navigateFocusedView(activity, services, state.fullGraph, {
        command: { type: "focus.replace", objectRefs, activeObjectRef },
        dispatch: (command) => services.singleViewSession.dispatch(command),
        readGraph: () => state.graph,
        isReady: () => services.singleViewSession.isWorkspaceReady(),
        resetViewport: () => services.setSingleTransform({ x: 0, y: 0, scale: 1 }, { fitNext: true }),
        rebuild: (options) => services.renderCurrentModuleGraph({ ...options, signal }),
        onAccepted: () => {
          if (focusTargets[0]?.kind === "net") services.setSelectedNet(focusTargets[0].localId);
          else services.setSelectedNode(firstNodeId);
          services.updateViewControls();
        },
        onRejected: (reason) => reject(new Error(`Startup focus rejected: ${reason}`)),
        onCancelled: () => reject(cancelledFocus()), onFailed: reject,
        onRendered: (graph) => {
          if (focusTargets[0]?.kind === "net") {
            const edge = graph.edges.find((item) => item.net === focusTargets[0].localId);
            services.setSelectedNet(focusTargets[0].localId);
            if (edge) services.centerGraphPoint(services.getEdgeCenter(edge));
          } else {
            const positioned = graph.nodes.find((item) => item.id === firstNodeId);
            services.setSelectedNode(positioned?.id || null);
            if (positioned) {
              focusPositionedCell(positioned, elements.mount, state.transform, services.setSingleTransform);
              services.applyTransform();
            }
          }
          if (focusTargets[0]?.kind === "net") {
            services.applyTransform();
          }
          resolve();
        }
      });
    });
  }

  function cancelledFocus() {
    const error = new Error("Focus operation cancelled");
    error.name = "AbortError";
    return error;
  }

  function normalizeStartupFocusTarget(value) {
    if (value && typeof value === "object") {
      return {
        kind: ["net", "expression"].includes(value.kind) ? value.kind : "cell",
        localId: String(value.localId || value.name || "").trim(),
        rootModuleName: value.rootModuleName || null,
        occurrencePath: Array.isArray(value.occurrencePath) ? [...value.occurrencePath] : []
      };
    }
    return { kind: "cell", localId: String(value || "").replace(/^cell:/, "").trim(), occurrencePath: [] };
  }

  function zoomToCompareSelection() {
    const { selectedKind, selectedName } = state.compare;
    if (!canZoomCompareSelection(state.compare)) return;
    const activeSide = state.compare.selectedSide || "left";
    const activeGraph = state.compare.graphs[activeSide];
    const sides = state.compare.selectionSynchronized && selectedKind !== "cross-path" ? ["left", "right"] : [activeSide];
    let located = false;
    for (const side of sides) {
      const graph = state.compare.graphs[side];
      const mount = side === "left" ? elements.leftMount : elements.rightMount;
      const commit = (transform) => {
        services.setCompareTransform(side, transform, false);
        located = true;
      };
      if (selectedKind === "net") {
        const netName = side === activeSide ? selectedName : getCompareNetCounterpartName(activeGraph, graph, selectedName);
        const edge = findGraphNetEdges(graph, netName)[0];
        if (edge) focusPositionedEdge(edge, mount, state.compare.transforms[side], commit);
      } else {
        const node = findCompareNode(graph, selectedKind, selectedName);
        if (node) zoomSelectedNode(node, side, mount, state.compare.transforms[side], commit);
      }
    }
    if (!located) {
      services.setStatus(`Compare ${selectedKind} ${selectedName} is unavailable in this view`);
      return;
    }
    services.applyCompareTransforms();
    services.recordViewHistory();
    services.setStatus(`Focused compare ${selectedKind} ${selectedName}`);
  }

  function zoomSelectedNode(node, side, mount, transform, commit) {
    return zoomSelection(side, { nodeId: node.id }, () => focusPositionedCell(node, mount, transform, commit));
  }

  function zoomSelection(side, target, locate) {
    try { return locate(); }
    catch (error) {
      if (readErrorField(error, "name") !== "AbortError" && readErrorField(error, "code") !== "CANCELLED") {
        try {
          const graph = side ? state.compare.graphs?.[side] : state.graph;
          logSelectionZoomFailure?.({ operation: "navigation.zoom-selection", code: "navigation.zoom-failed",
            ...target, moduleName: graph?.moduleName, viewMode: graph?.view?.mode,
            side, view: side ? "compare" : "single", sessionId: side ? "compare:" + side : "single:primary",
            retainedSelection: true, error });
        } catch { /* Preserve the original viewport failure. */ }
      }
      throw error;
    }
  }

  function focusPositionedCell(node, mount, currentTransform, commit) {
    focusInViewport(node, 320, mount, currentTransform, commit);
  }

  function focusPositionedEdge(edge, mount, currentTransform, commit) {
    const point = services.getEdgeCenter(edge);
    if (!point) return;
    focusInViewport({ x: point.x - 50, y: point.y - 18, width: 100, height: 36 }, 260, mount, currentTransform, commit);
  }

  function focusInViewport(bounds, targetPixels, mount, currentTransform, commit) {
    const host = getViewportHost(mount);
    const viewBox = host?.getContentBounds(), viewport = host?.getViewportRect();
    if (!viewBox || !viewport) return;
    cancelCanvasGestures(mount);
    commit(getFocusedObjectTransform({
      viewBox,
      viewportWidth: viewport.width,
      viewportHeight: viewport.height,
      bounds,
      targetPixels,
      minimumScale: 0.25,
      maximumScale: getAdaptiveMaxScale(viewBox.width, viewport.width, viewBox.height, viewport.height),
      currentTransform
    }));
  }

  return Object.freeze({ focusSelectedCell, selectStartupModule, focusStartupCell, focusStartupCells, normalizeStartupFocusTarget, focusPositionedCell, focusPositionedEdge });
}

export const focusNavigationPorts = Object.freeze({
  historyActions: {
    "focusSelectedCell": "Focus selected object",
    "focusStartupCells": "Focus startup targets",
    "focusStartupCell": "Focus startup target"
  },
  state: [
    "compare", "currentModule", "design", "fullGraph", "graph", "occurrenceContext", "selectedNet",
    "selectedNodeId", "selectionFocusRequestId", "transform"
  ],
  elements: [
    "leftMount", "mount", "rightMount"
  ],
  services: [
    "applyCompareTransforms", "applyTransform", "centerGraphPoint", "getEdgeCenter",
    "recordViewHistory", "renderCurrentModuleGraph", "selectModule", "setCompareTransform",
    "setSelectedNet", "setSelectedNode", "setSingleTransform", "setStatus", "singleViewSession",
    "updateViewControls"
  ]
});
