import { toggleFocusedRootNodeId } from "./focusedSelection.js";
import { startCanvasPan, finishCanvasPan } from "../ui/canvas_pan_controller.js";
import { findReferencedModule } from "./moduleNavigation.js";
import { findModuleOccurrences, buildModuleHierarchy } from "../domains/netlist/module_hierarchy.js";
import { startCanvasNodeDrag } from "../ui/canvas_node_drag_controller.js";
import { getViewportHost } from "../ui/viewport_host.js";
import { buildAdjustedView } from "../application/adjusted_view.js";
import { createNetlistScene } from "../domains/netlist/netlist_scene.js";
import { hasHierarchyPinTargets, hasHierarchyImplementation } from "../domains/netlist/netlist_presentation_policy.js";
import { applyWorkspaceOverrides } from "./layoutWorkspace.js";
import { DISABLED_DEBUG_EDITING } from "./debug_editing.js";

// Legacy workbench adapter. State and elements are restricted ports supplied
// by the composition root; peer actions are explicit, late-bound services.
export function createCanvasController({ state, elements, services, navigatePin, scheduleAdjustedDrag, debugEditing = DISABLED_DEBUG_EDITING }) {
  function handleWheel(event) {
    if (state.compare.active) {
      services.handleCompareWheel(event);
      return;
    }
    if (!getViewportHost(elements.mount)?.getContentBounds()) {
      return;
    }
    event.preventDefault();
    services.queueWheelGesture({
      mode: "single",
      clientX: event.clientX,
      clientY: event.clientY,
      deltaY: event.deltaY
    });
  }

  function handlePointerDown(event) {
    if (state.compare.active) {
      services.handleComparePointerDown(event);
      return;
    }
    const host = getViewportHost(elements.mount);
    if (!host?.getContentBounds() || event.button !== 0) {
      return;
    }
    services.wheelGestureController.flush();

    const hit = host.hitTest(event.clientX, event.clientY, event.target);
    const nodeId = hit?.nodeId;
    if (debugEditing.isActive(state.calibrationMode) && nodeId) {
      startNodeDrag(event, nodeId);
      return;
    }
    if (hit?.kind === "wire" || hit?.kind === "bus-tap") {
      services.setSelectedNet(hit.netName);
      return;
    }
    if (nodeId) {
      const clickedNode = state.graph?.nodes.find((node) => node.id === nodeId);
      if (event.shiftKey && clickedNode?.kind === "cell" && state.graph?.view?.mode !== "cross-hierarchy-path") {
        return services.runViewHistoryTransaction({ label: "Toggle Focused root" }, () => {
          const nextRoots = toggleFocusedRootNodeId(state.focusedRootNodeIds, clickedNode.id);
          services.setSelectedNode(clickedNode.id);
          services.replaceSingleFocusedRoots(nextRoots,
            nextRoots.includes(clickedNode.id) ? clickedNode.id : null);
          services.setSingleTransform({ x: 0, y: 0, scale: 1 }, { fitNext: true });
          services.renderCurrentModuleGraph();
          services.setStatus(nextRoots.includes(clickedNode.id)
            ? `Added Focused root: ${clickedNode.label}`
            : `Removed Focused root: ${clickedNode.label}`);
        });
      }
      services.setSelectedNode(nodeId);
      return;
    }

    startCanvasPan({
      event,
      target: elements.canvas,
      host,
      readTransform: () => state.transform,
      commit(transform) {
        services.setSingleTransform(transform);
        services.applyTransform(false);
      },
      onEnd({ didPan, cancelled }) {
        if (didPan && !cancelled) services.commitViewHistory({ label: "Viewport gesture" });
        if (!didPan && !cancelled) services.setSelectedNode(null);
      }
    });
  }

  function handleCanvasDoubleClick(event) {
    const sideElement = state.compare.active ? event.target.closest?.("[data-compare-side]") : null;
    const side = sideElement?.dataset.compareSide;
    if (state.compare.active && !side) return;
    const mount = sideElement ? sideElement.querySelector(".schematic-mount") : elements.mount;
    const hit = getViewportHost(mount)?.hitTest(event.clientX, event.clientY, event.target);
    if (!hit?.nodeId) return;
    const graph = side ? state.compare.graphs[side] : state.graph;
    const node = graph?.nodes.find((item) => item.id === hit.nodeId);
    if ((hit.kind === "port" || (hit.kind === "pin" && hasHierarchyPinTargets(node))) && navigatePin) {
      event.preventDefault();
      event.stopPropagation();
      return navigatePin({ ...hit, side: side || hit.side });
    }
    const sourceModule = side ? services.getCompareModule(side) : state.currentModule;
    if (!hasHierarchyImplementation(node)) return;

    const referencedModule = findReferencedModule(state.design, node);
    if (!referencedModule) {
      services.setStatus(`Module definition not found: ${node.referencedModuleName}`);
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    const occurrenceNavigation = resolveChildOccurrenceNavigation(sourceModule, node, state.compare.active);
    if (state.compare.active) services.exitCompareView();
    const readyMessage = `Opened submodule ${referencedModule.displayName} from ${sourceModule?.displayName || "module"}.${node.label}`;
    services.selectModule(referencedModule.name, { readyMessage, ...occurrenceNavigation });
    services.setStatus(readyMessage);
  }

  function resolveChildOccurrenceNavigation(sourceModule, node, fromCompare) {
    const instance = node?.ref?.instance || node?.ref?.localId || node?.id?.replace(/^cell:/, "");
    if (!sourceModule || !instance) return {};
    if (!fromCompare && state.currentModule?.name === sourceModule.name && state.occurrenceContext) {
      return {
        rootModuleName: state.occurrenceContext.rootModuleName || sourceModule.name,
        occurrencePath: [...(state.occurrenceContext.occurrencePath || []), instance]
      };
    }
    const occurrences = findModuleOccurrences(buildModuleHierarchy(state.design), sourceModule.name);
    if (occurrences.length !== 1) return {};
    return {
      rootModuleName: occurrences[0].rootModuleName,
      occurrencePath: [...occurrences[0].occurrencePath, instance]
    };
  }

  function startNodeDrag(event, nodeId) {
    if (!debugEditing.isActive(state.calibrationMode)) return;
    const graph = state.graph;
    const node = graph?.nodes.find((item) => item.id === nodeId);
    if (!node) {
      return;
    }

    services.setSelectedNode(nodeId, false);
    let draggedPosition = state.nodePositions.get(nodeId);
    startCanvasNodeDrag({
      event,
      target: elements.canvas,
      mount: elements.mount,
      graph,
      node,
      getPreviousPosition: () => draggedPosition,
      updatePosition: (position) => { draggedPosition = position; },
      onPreview({ position, snap }) {
        if (snap) {
          services.setStatus(`${node.label}: snapped ${snap.net} to y=${snap.targetY}`);
        } else {
          services.setStatus(`${node.label}: x=${position.x}, y=${position.y}`);
        }
      },
      onEnd({ moved, cancelled }) {
        if (!moved && !cancelled) services.commitViewHistory({ label: "Select object" });
      },
      onCommit({ preview }) {
        services.setStatus(`Rerouting ${node.label}…`);
        scheduleAdjustedDrag({ target: elements.mount, graph, preview,
          isCurrent: () => state.graph === graph && !state.compare.active,
          commit: isCurrent => commitNodeDrag(nodeId, { position: draggedPosition, isCurrent })
        });
      }
    });
  }

  async function commitNodeDrag(nodeId, { position, isCurrent } = {}) {
    const canEdit = debugEditing.capture(() => state.calibrationMode);
    if (!canEdit()) return { cancelled: true };
    if (!state.autoGraph) {
      services.renderCurrentModuleGraph();
      return;
    }
    const source = state.graph;
    const adjusted = buildAdjustedView(state.autoGraph, {
      nodePositions: position ? new Map(state.nodePositions).set(nodeId, position) : state.nodePositions,
      nodeSizes: state.nodeSizes,
      layoutPolicy: state.layoutPolicy,
      applyOverrides: applyWorkspaceOverrides,
      createScene: (graph) => createNetlistScene(graph, { presentationPolicy: state.presentationPolicy })
    });
    const result = await services.renderGraphMount(elements.mount, adjusted.graph, { scene: adjusted.scene, adjusted: true,
      isCurrent: () => canEdit() && !state.compare.active && state.graph === source && isCurrent?.() !== false,
      onMounted() {
        state.graph = adjusted.graph;
        state.scene = adjusted.scene;
        if (position) services.updateSingleOverrides((overrides) => overrides.nodePositions.set(nodeId, position));
      }
    });
    if (result?.cancelled) return result;
    services.setSelectedNode(nodeId, false);
    services.applyTransform();
    services.updateCalibrationControls();
    services.setStatus(`Layout overrides: ${state.nodePositions.size} moved node(s)`);
    return result;
  }

  function fitToView() {
    finishCanvasPan(elements.canvas);
    services.wheelGestureController.flush();
    if (state.compare.active) {
      services.setCompareTransform("left", { x: 0, y: 0, scale: 1 }, false, { fitCurrent: true });
      services.setCompareTransform("right", { x: 0, y: 0, scale: 1 }, false, { fitCurrent: true });
      services.applyCompareTransforms();
      services.setStatus("Fit both compare views");
      services.recordViewHistory();
      return;
    }
    services.setSingleTransform({ x: 0, y: 0, scale: 1 }, { fitCurrent: true });
    services.applyTransform();
    services.recordViewHistory();
  }

  return Object.freeze({ handleWheel, handlePointerDown, handleCanvasDoubleClick, resolveChildOccurrenceNavigation, startNodeDrag, commitNodeDrag, fitToView });
}

export const canvasPorts = Object.freeze({
  historyActions: {
    "fitToView": "Fit view",
    "handleCanvasDoubleClick": "Open child module"
  },
  state: [
    "autoGraph", "calibrationMode", "compare", "currentModule", "design", "focusedRootNodeIds", "graph",
    "layoutPolicy", "nodePositions", "nodeSizes", "occurrenceContext", "presentationPolicy", "scene",
    "transform"
  ],
  elements: [
    "canvas", "mount"
  ],
  services: [
    "applyCompareTransforms", "applyTransform", "exitCompareView", "getCompareModule",
    "handleComparePointerDown", "handleCompareWheel", "commitViewHistory", "runViewHistoryTransaction", "queueWheelGesture",
    "recordViewHistory", "renderCurrentModuleGraph", "renderGraphMount", "replaceSingleFocusedRoots",
    "selectModule", "setCompareTransform", "setSelectedNet", "setSelectedNode",
    "setSingleTransform", "setStatus", "updateCalibrationControls", "updateSingleOverrides", "wheelGestureController"
  ]
});
