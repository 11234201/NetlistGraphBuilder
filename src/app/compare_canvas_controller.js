import { resetCompareRootViewport } from "./compare_sync_settings.js";
import { getCompareNodeName, getCompareNodeSelectionKind } from "../domains/netlist/compare_objects.js";
import { startCanvasPan } from "../ui/canvas_pan_controller.js";
import {
  normalizeFocusedRootNodeIds as normalizeFocusedSelectionRoots,
  toggleFocusedRootNodeId
} from "./focusedSelection.js";
import { startCanvasNodeDrag } from "../ui/canvas_node_drag_controller.js";
import { readSchematicConnectionHit } from "../ui/schematic_selection_controller.js";
import { getSteppedZoomedTransform, clientPointToViewBox } from "../ui/viewport.js";
import { paintSchematicViewport, schematicViewportRect } from "../ui/schematic_viewport.js";
import { buildAdjustedView } from "../application/adjusted_view.js";
import { createNetlistScene } from "../domains/netlist/netlist_scene.js";
import { getLayoutProvider } from "../layout/layoutProvider.js";
import { applyWorkspaceOverrides } from "./layoutWorkspace.js";
import { readPinHierarchyHit } from "../ui/pin_hierarchy_hit.js";
import { createCompareTerminalCentering } from "./compare_terminal_centering.js";

// Legacy workbench adapter. State and elements are restricted ports supplied
// by the composition root; peer actions are explicit, late-bound services.
export function createCompareCanvasController({ state, elements, services, readTerminalCenteringScope }) {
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
    const svg = sideElement?.querySelector("svg");
    if (!side || !svg) return;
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
    const svg = sideElement?.querySelector("svg");
    if (!side || !svg || event.button !== 0) return;
    services.wheelGestureController.flush();
    const nodeElement = event.target.closest("[data-node-id]");
    const graphNode = nodeElement && state.compare.graphs[side]?.nodes.find((node) => node.id === nodeElement.dataset.nodeId);
    if (state.calibrationMode && graphNode) {
      startCompareNodeDrag(event, side, graphNode);
      return;
    }
    const netName = readSchematicConnectionHit(event.target);
    if (netName !== null) {
      services.selectCompareObject("net", netName, true, side);
      return;
    }
    if (nodeElement) {
      if (event.shiftKey && graphNode?.kind === "cell") {
        return services.runViewHistoryTransaction({ label: "Toggle Compare Focused root" }, () => {
          services.selectCompareObject("cell", getCompareNodeName(graphNode), false, side);
          toggleCompareFocusedRoot(side, graphNode.id);
        });
      }
      const kind = getCompareNodeSelectionKind(graphNode), name = getCompareNodeName(graphNode);
      if (readPinHierarchyHit(event.target)) {
        terminalCentering.selectTerminal(kind, name, side, state.compare.graphs[side]?.moduleName);
      } else services.selectCompareObject(kind, name, true, side);
      return;
    }
    startCanvasPan({
      event,
      target: elements.canvas,
      svg,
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
    const mount = side === "left" ? elements.leftMount : elements.rightMount;
    services.selectCompareObject(getCompareNodeSelectionKind(node), getCompareNodeName(node), false, side, false);
    let draggedPosition = state.compare.nodePositions[side].get(node.id);
    startCanvasNodeDrag({
      event,
      target: elements.canvas,
      mount,
      graph: state.compare.graphs[side],
      node,
      getPreviousPosition: () => draggedPosition,
      updatePosition: (position) => { draggedPosition = position; },
      onEnd({ moved, cancelled }) {
        if (!moved && !cancelled) services.commitViewHistory({ label: "Select Compare object" });
      },
      onCommit({ preview }) {
        services.updateCompareOverrides(side, (overrides) => overrides.nodePositions.set(node.id, draggedPosition));
        services.setStatus(`Rerouting ${side} ${node.label}…`);
        runAfterNextPaint(() => {
          preview.clear();
          renderAdjustedCompareSide(side).then((result) => {
            if (!result?.cancelled) services.setStatus(`${side} ${node.label}: position adjusted`);
          });
        });
      }
    });
  }

  function queueWheelGesture(sample) {
    services.wheelGestureController.queue(sample);
  }

  function applyPendingWheelGesture(sample) {
    if (!sample) return;
    if (sample.mode === "compare") {
      const mount = sample.side === "left" ? elements.leftMount : elements.rightMount;
      const svg = mount.querySelector("svg");
      if (!svg) return;
      const rect = schematicViewportRect(svg);
      const point = eventPointToSvg(svg, sample);
      setCompareTransform(sample.side, getSteppedZoomedTransform(
        state.compare.transforms[sample.side],
        point,
        sample.steps,
        svg.viewBox.baseVal.width,
        rect.width,
        0.25,
        svg.viewBox.baseVal.height,
        rect.height
      ));
      return;
    }
    const svg = getSvg();
    if (!svg) return;
    const rect = schematicViewportRect(svg);
    const point = eventPointToSvg(svg, sample);
    services.setSingleTransform(getSteppedZoomedTransform(
      state.transform,
      point,
      sample.steps,
      svg.viewBox.baseVal.width,
      rect.width,
      0.25,
      svg.viewBox.baseVal.height,
      rect.height
    ));
    services.applyTransform(false);
  }

  function runAfterNextPaint(task) {
    const requestFrame = globalThis.requestAnimationFrame ||
      ((callback) => globalThis.setTimeout(callback, 0));
    requestFrame(() => globalThis.setTimeout(task, 0));
  }

  function renderAdjustedCompareSide(side, renderOptions = {}) {
    const autoGraph = state.compare.autoGraphs[side];
    if (!autoGraph) {
      services.renderCompareGraphs();
      return Promise.resolve();
    }
    const { graph, scene } = buildAdjustedView(autoGraph, {
      nodePositions: state.compare.nodePositions[side],
      nodeSizes: state.compare.nodeSizes[side],
      layoutPolicy: state.layoutPolicy,
      applyOverrides: applyWorkspaceOverrides,
      createScene: (graph) => createNetlistScene(graph, { presentationPolicy: services.compareViewSessions.readState(side).presentationPolicy })
    });
    state.compare.graphs[side] = graph;
    state.compare.scenes[side] = scene;
    const mount = side === "left" ? elements.leftMount : elements.rightMount;
    return services.renderGraphMount(mount, graph, { ...renderOptions, scene: state.compare.scenes[side] }).then((result) => {
      if (result?.cancelled) return result;
      services.applyCompareHighlights();
      applyCompareTransforms();
      services.updateCalibrationControls();
      return result;
    });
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
      const mount = side === "left" ? elements.leftMount : elements.rightMount;
      const content = mount.querySelector(".schematic-content");
      if (!content) continue;
      const { scale } = state.compare.transforms[side];
      paintSchematicViewport(content, state.compare.transforms[side]);
      mount.closest(".compare-side")?.classList.toggle("is-low-detail", scale < 0.65);
    }
  }

  function eventPointToSvg(svg, event) {
    const rect = schematicViewportRect(svg);
    return clientPointToViewBox(
      { x: event.clientX, y: event.clientY },
      rect,
      svg.viewBox.baseVal
    );
  }

  function getSvg() {
    return elements.mount.querySelector("svg");
  }

  function getCurrentLayoutProvider() {
    return getLayoutProvider(state.layoutProviderId);
  }

  return Object.freeze({ handleCompareWheel, handleComparePointerDown, toggleCompareFocusedRoot, startCompareNodeDrag, queueWheelGesture, applyPendingWheelGesture, runAfterNextPaint, renderAdjustedCompareSide, setCompareTransform, applyCompareTransforms, eventPointToSvg, getSvg, getCurrentLayoutProvider });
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
