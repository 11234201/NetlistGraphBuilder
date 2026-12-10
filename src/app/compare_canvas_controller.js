import { resetCompareRootViewport } from "./compare_sync_settings.js";
import { getCompareNodeName, getCompareNodeSelectionKind } from "../domains/netlist/compare_objects.js";
import { startCanvasPan } from "../ui/canvas_pan_controller.js";
import {
  normalizeFocusedRootNodeIds as normalizeFocusedSelectionRoots,
  toggleFocusedRootNodeId
} from "./focusedSelection.js";
import { startCanvasNodeDrag } from "../ui/canvas_node_drag_controller.js";
import { getViewportHost } from "../ui/viewport_host.js";
import { getSteppedZoomedTransform } from "../ui/viewport.js";
import { buildAdjustedView } from "../application/adjusted_view.js";
import { createNetlistScene } from "../domains/netlist/netlist_scene.js";
import { hasHierarchyPinTargets } from "../domains/netlist/netlist_presentation_policy.js";
import { getLayoutProvider } from "../layout/layoutProvider.js";
import { applyWorkspaceOverrides } from "./layoutWorkspace.js";
import { createCompareTerminalCentering } from "./compare_terminal_centering.js";
import { DISABLED_DEBUG_EDITING } from "./debug_editing.js";

// Legacy workbench adapter. State and elements are restricted ports supplied
// by the composition root; peer actions are explicit, late-bound services.
export function createCompareCanvasController({ state, elements, services, readTerminalCenteringScope, scheduleAdjustedDrag, debugEditing = DISABLED_DEBUG_EDITING }) {
  const mountFor = side => side === "left" ? elements.leftMount : elements.rightMount;
  const terminalCentering = createCompareTerminalCentering({
    readCanvas: () => elements.canvas, readScope: readTerminalCenteringScope,
    select: (...args) => services.selectCompareObject(...args),
    runHistory: (...args) => services.runViewHistoryTransaction(...args),
    bindHistory: (...args) => services.bindViewHistoryCallbacks(...args),
    logProcess: (...args) => services.logProcess(...args)
  });

  function handleCompareWheel(event) {
    terminalCentering.cancel();
    const sideElement = event.target.closest("[data-compare-side]");
    const side = sideElement?.dataset.compareSide;
    if (!side || !getViewportHost(mountFor(side))?.getContentBounds()) return;
    event.preventDefault();
    queueWheelGesture({
      mode: "compare",
      side,
      clientX: event.clientX,
      clientY: event.clientY,
      deltaY: event.deltaY
    });
  }

  function handleComparePointerDown(event) {
    terminalCentering.cancel();
    const sideElement = event.target.closest("[data-compare-side]");
    const side = sideElement?.dataset.compareSide;
    if (!side || event.button !== 0) return;
    const host = getViewportHost(mountFor(side));
    if (!host?.getContentBounds()) return;
    services.wheelGestureController.flush();
    const hit = host.hitTest(event.clientX, event.clientY, event.target);
    const graphNode = hit?.nodeId && state.compare.graphs[side]?.nodes.find((node) => node.id === hit.nodeId);
    if (debugEditing.isActive(state.calibrationMode) && graphNode) {
      startCompareNodeDrag(event, side, graphNode);
      return;
    }
    if (hit?.kind === "wire" || hit?.kind === "bus-tap") {
      services.selectCompareObject("net", hit.netName, true, side);
      return;
    }
    if (hit?.nodeId) {
      if (graphNode?.hierarchyRootModuleName && graphNode.objectRef) {
        services.selectCompareObject("cross-path", graphNode.id, true, side, true, { localOnly: true });
        return;
      }
      if (event.shiftKey && graphNode?.kind === "cell") {
        return services.runViewHistoryTransaction({ label: "Toggle Compare Focused root" }, () => {
          services.selectCompareObject("cell", getCompareNodeName(graphNode), false, side);
          toggleCompareFocusedRoot(side, graphNode.id);
        });
      }
      const kind = getCompareNodeSelectionKind(graphNode), name = getCompareNodeName(graphNode);
      if (hit.kind === "port" || (hit.kind === "pin" && hasHierarchyPinTargets(graphNode))) {
        terminalCentering.selectTerminal(kind, name, side, state.compare.graphs[side]?.moduleName);
      } else services.selectCompareObject(kind, name, true, side);
      return;
    }
    startCanvasPan({
      event,
      target: elements.canvas,
      host,
      readTransform: () => state.compare.transforms[side],
      commit: (transform) => setCompareTransform(side, transform),
      onEnd({ didPan, cancelled }) {
        if (didPan && !cancelled) services.commitViewHistory({
          label: "Viewport gesture",
          affectedSessionIds: [`compare:${side}`]
        });
      }
    });
  }

  function toggleCompareFocusedRoot(side, nodeId) {
    const roots = normalizeFocusedSelectionRoots(state.compare.focusedRootNodeIds?.[side]);
    const nextRoots = toggleFocusedRootNodeId(roots, nodeId);
    services.setCompareFocusedRootNodeIds(side, nextRoots, nextRoots.includes(nodeId) ? nodeId : null);
    const matchedNode = services.syncCompareFocusedRootNode(side, nodeId, nextRoots.includes(nodeId) ? "add" : "remove");
    resetCompareRootViewport(state.compare, side, setCompareTransform);
    services.updateViewControls();
    services.renderCompareGraphs();
    const node = state.compare.fullGraphs?.[side]?.nodes.find((item) => item.id === nodeId);
    const missingMatch = state.compare.focusedRootsSynchronized !== false && nextRoots.includes(nodeId) && !matchedNode;
    services.setStatus(nextRoots.includes(nodeId)
      ? `Added Compare ${side} Focused root: ${node?.label || nodeId}${missingMatch ? " (no matching cell on other side)" : ""}`
      : `Removed Compare ${side} Focused root: ${node?.label || nodeId}`);
  }

  function startCompareNodeDrag(event, side, node) {
    if (!debugEditing.isActive(state.calibrationMode)) return;
    const mount = mountFor(side);
    const graph = state.compare.graphs[side];
    services.selectCompareObject(getCompareNodeSelectionKind(node), getCompareNodeName(node), false, side, false);
    let draggedPosition = state.compare.nodePositions[side].get(node.id);
    startCanvasNodeDrag({
      event,
      target: elements.canvas,
      mount,
      graph,
      node,
      getPreviousPosition: () => draggedPosition,
      updatePosition: (position) => { draggedPosition = position; },
      onEnd({ moved, cancelled }) {
        if (!moved && !cancelled) services.commitViewHistory({ label: "Select Compare object" });
      },
      onCommit({ preview }) {
        services.setStatus(`Rerouting ${side} ${node.label}…`);
        scheduleAdjustedDrag({ target: mount, graph, preview,
          isCurrent: () => state.compare.active && state.compare.graphs[side] === graph,
          async commit(isCurrent) {
            const result = await renderAdjustedCompareSide(side, { position: draggedPosition, nodeId: node.id, isCurrent });
            if (!result?.cancelled) services.setStatus(`${side} ${node.label}: position adjusted`);
          }
        });
      }
    });
  }

  function queueWheelGesture(sample) {
    services.wheelGestureController.queue(sample);
  }

  function applyPendingWheelGesture(sample) {
    if (!sample) return;
    const side = sample.mode === "compare" ? sample.side : null;
    const host = getViewportHost(side ? mountFor(side) : elements.mount);
    const bounds = host?.getContentBounds(), rect = host?.getViewportRect();
    const point = host?.screenToViewport(sample.clientX, sample.clientY);
    if (!bounds || !rect || !point) return;
    const transform = side ? state.compare.transforms[side] : state.transform;
    const next = getSteppedZoomedTransform(transform, point, sample.steps, bounds.width, rect.width, 0.25, bounds.height, rect.height);
    if (side) setCompareTransform(side, next);
    else {
      services.setSingleTransform(next);
      services.applyTransform(false);
    }
  }

  function runAfterNextPaint(task) {
    const requestFrame = globalThis.requestAnimationFrame ||
      ((callback) => globalThis.setTimeout(callback, 0));
    requestFrame(() => globalThis.setTimeout(task, 0));
  }

  async function renderAdjustedCompareSide(side, { position, nodeId, isCurrent, ...renderOptions } = {}) {
    const canEdit = debugEditing.capture(() => state.calibrationMode);
    if (position && !canEdit()) return { cancelled: true };
    const autoGraph = state.compare.autoGraphs[side];
    if (!autoGraph) {
      services.renderCompareGraphs();
      return;
    }
    const source = state.compare.graphs[side];
    const nodePositions = state.compare.nodePositions[side];
    const { graph, scene } = buildAdjustedView(autoGraph, {
      nodePositions: position ? new Map(nodePositions).set(nodeId, position) : nodePositions,
      nodeSizes: state.compare.nodeSizes[side],
      layoutPolicy: state.layoutPolicy,
      applyOverrides: applyWorkspaceOverrides,
      createScene: (graph) => createNetlistScene(graph, { presentationPolicy: services.compareViewSessions.readState(side).presentationPolicy })
    });
    const mount = mountFor(side);
    const result = await services.renderGraphMount(mount, graph, { ...renderOptions, scene, adjusted: true,
      isCurrent: () => (!position || canEdit()) && state.compare.active && state.compare.graphs[side] === source && isCurrent?.() !== false,
      onMounted() {
        state.compare.graphs[side] = graph;
        state.compare.scenes[side] = scene;
        if (position) services.updateCompareOverrides(side, (overrides) => overrides.nodePositions.set(nodeId, position));
      }
    });
    if (result?.cancelled) return result;
    services.applyCompareHighlights();
    applyCompareTransforms();
    services.updateCalibrationControls();
    return result;
  }

  function setCompareTransform(side, transform, synchronize = state.compare.synchronized) {
    services.compareViewSessions.dispatch(side, { type: "viewport.set", viewport: transform });
    if (synchronize) {
      services.compareViewSessions.dispatch(side === "left" ? "right" : "left", {
        type: "viewport.set",
        viewport: transform
      });
    }
    applyCompareTransforms();
  }

  function applyCompareTransforms() {
    for (const side of ["left", "right"]) {
      const mount = mountFor(side);
      const host = getViewportHost(mount);
      if (!host?.getPresentationElement?.()) continue;
      const { scale } = state.compare.transforms[side];
      host.setTransform(state.compare.transforms[side]);
      mount.closest(".compare-side")?.classList.toggle("is-low-detail", scale < 0.65);
    }
  }

  function getCurrentLayoutProvider() {
    return getLayoutProvider(state.layoutProviderId);
  }

  return Object.freeze({ handleCompareWheel, handleComparePointerDown, toggleCompareFocusedRoot, startCompareNodeDrag, queueWheelGesture, applyPendingWheelGesture, runAfterNextPaint, renderAdjustedCompareSide, setCompareTransform, applyCompareTransforms, getCurrentLayoutProvider });
}

export const compareCanvasPorts = Object.freeze({
  state: [
    "calibrationMode", "compare", "layoutPolicy", "layoutProviderId", "presentationPolicy", "transform"
  ],
  elements: [
    "canvas", "leftMount", "mount", "rightMount"
  ],
  services: [
    "applyCompareHighlights", "applyTransform", "bindViewHistoryCallbacks", "compareViewSessions", "commitViewHistory", "logProcess", "runViewHistoryTransaction",
    "renderCompareGraphs", "renderGraphMount", "selectCompareObject", "setCompareFocusedRootNodeIds",
    "setSingleTransform", "setStatus", "syncCompareFocusedRootNode", "updateCalibrationControls",
    "updateCompareOverrides", "updateViewControls", "wheelGestureController"
  ]
});
