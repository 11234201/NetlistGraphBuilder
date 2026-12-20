import { stageSingleFocus, stageCompareRoots } from "./focused_transition.js";
import { createFocusedRootList } from "../ui/focused_root_list.js";
import { canZoomNetlistSelection, resolveFocusedRootContext, selectedCompareRootCell, selectedFocusedRootNet } from "./focused_root_context.js";
import {
  normalizeFocusedRootNodeIds as normalizeFocusedSelectionRoots,
  resolveFocusedRootState,
  compareRootResult,
  resolveFocusedRootTarget,
  focusedNetRootId,
  focusedNetName,
  resolveFocusedRootAction
} from "./focusedSelection.js";
import { findCompareNode, getCompareNodeName } from "./compareWorkspace.js";
import { handleFocusShortcut } from "../ui/focus_shortcut.js";
import { executeViewEffects } from "../application/view_effects.js";
import { isExpressionNode } from "../domains/netlist/expression_objects.js";

// Legacy workbench adapter. State and elements are restricted ports supplied
// by the composition root; peer actions are explicit, late-bound services.
export function createFocusedRootsController({ state, elements, services, readAnalysisTarget = () => null }) {
  const getFocusedRootContext = (side) => resolveFocusedRootContext(state, side);
  const { renderFocusedRootList, handleFocusedRootsFilter } = createFocusedRootList({
    elements, readContext: getFocusedRootContext, netNameForRoot: focusedNetName,
    readRefs: (side) => side ? state.compare.focusedRootRefs?.[side] : state.focusedRootRefs,
    readOccurrence: () => state.occurrenceContext?.occurrencePath
  });

  function runSingleFocusedCommand(command, options = {}) {
    return stageSingleFocus({ state, services, command, options });
  }

  function getSelectedSingleCell() {
    return state.fullGraph?.nodes.find(
      (node) => node.id === state.selectedNodeId && node.kind === "cell"
    ) || null;
  }

  function setCompareFocusedRootNodeIds(side, value, activeRootNodeId = null) {
    const resolved = resolveFocusedRootState(value, activeRootNodeId, state.compare.activeFocusedRootNodeId[side]);
    return { side, ...resolved };
  }

  function applyCompareFocusedEffects(side, results) {
    return stageCompareRoots(state.compare, services, side, results);
  }

  function syncCompareFocusedRootNode(side, nodeId, operation, results = []) {
    if (state.compare.focusedRootsSynchronized === false) return null;
    const oppositeSide = side === "left" ? "right" : "left";
    if (operation === "clear") {
      results.push(setCompareFocusedRootNodeIds(oppositeSide, []));
      return null;
    }
    const sourceNode = state.compare.fullGraphs?.[side]?.nodes.find((node) => node.id === nodeId);
    const oppositeGraph = state.compare.fullGraphs?.[oppositeSide] || state.compare.graphs?.[oppositeSide];
    const oppositeNode = findCompareNode(oppositeGraph, isExpressionNode(sourceNode) ? "expression" : "cell", getCompareNodeName(sourceNode));
    if (!oppositeNode) return null;
    const currentRoots = normalizeFocusedSelectionRoots(results.findLast(item => item.side === oppositeSide)?.rootNodeIds || state.compare.focusedRootNodeIds?.[oppositeSide]);
    if (operation === "replace") {
      results.push(setCompareFocusedRootNodeIds(oppositeSide, [oppositeNode.id], oppositeNode.id));
    } else if (operation === "remove") {
      results.push(setCompareFocusedRootNodeIds(oppositeSide, currentRoots.filter((id) => id !== oppositeNode.id)));
    } else if (operation === "add") {
      const action = resolveFocusedRootAction({ rootNodeIds: currentRoots }, { type: "add", nodeId: oppositeNode.id });
      if (action.rejected) return compareRootResult(oppositeSide, action);
      results.push(setCompareFocusedRootNodeIds(oppositeSide, action.rootNodeIds, action.activeRootNodeId));
    }
    return oppositeNode;
  }

  function setSelectedAsFocusedRoot() {
    if (readAnalysisTarget()) return;
    if (state.compare.active) return changeSelectedCompareRoot("set");
    const nodeId = resolveFocusedRootTarget(
      state.fullGraph,
      state.selectedNodeId,
      state.focusedRootNodeIds,
      state.viewMode
    );
    const rootId = nodeId || focusedNetRootId(selectedFocusedRootNet(state.graph, state.selectedNet));
    if (!rootId) return;
    if (focusedNetName(rootId)) {
      return runSingleFocusedCommand({
        type: "focus.set",
        objectRef: services.singleViewSession.objectRefForNet(focusedNetName(rootId))
      }, {
        onAccepted: () => services.setStatus(`Focused view around net ${focusedNetName(rootId)}`)
      });
    }
    const fullNode = state.fullGraph.nodes.find((node) => node.id === nodeId);
    const requestId = ++state.selectionFocusRequestId;
    return runSingleFocusedCommand({
      type: "focus.set",
      objectRef: services.singleViewSession.objectRefForNode(fullNode)
    }, {
      onRendered: (graph) => {
        if (requestId !== state.selectionFocusRequestId || !state.focusedRootNodeIds.includes(nodeId)) return;
        const node = graph.nodes.find((item) => item.id === nodeId);
        if (!node) return;
        services.setSelectedNode(nodeId);
        services.focusPositionedCell(node, elements.mount, state.transform, services.setSingleTransform);
        services.applyTransform();
        services.setStatus(`Focused neighborhood root: ${node.label}`);
      }
    });
  }

  function changeSelectedCompareRoot(type) {
    const { side, roots, activeRootNodeId, fullGraph, graph } = getFocusedRootContext();
    const { selectedKind, selectedName, focusedRootsSynchronized } = state.compare;
    const node = selectedCompareRootCell(fullGraph, state.compare);
    const net = selectedKind === "net" && (type === "remove" ? selectedName : selectedFocusedRootNet(graph, selectedName));
    const nodeId = node?.id || focusedNetRootId(net);
    if (!nodeId || (type === "add" && roots.includes(nodeId)) || (type === "remove" && !roots.includes(nodeId))) return;

    const action = resolveFocusedRootAction({ rootNodeIds: roots, activeRootNodeId }, { type, nodeId });
    if (action.rejected) return services.setStatus(compareRootResult(side, action).message);
    const results = [{ side, rootNodeIds: action.rootNodeIds, activeRootNodeId: action.activeRootNodeId }];
    const matched = node && syncCompareFocusedRootNode(side, nodeId, type === "set" ? "replace" : type, results);
    if (matched?.rejected) return services.setStatus(matched.message);
    applyCompareFocusedEffects(side, results);

    const label = node ? node.label : `net ${net}`;
    const missing = node && focusedRootsSynchronized !== false && !matched ? " (no matching cell on other side)" : "";
    if (type === "set") services.setStatus(`Focused compare ${side} view around ${label}${missing}`);
    else if (type === "add") services.setStatus(`Added ${label} to Compare ${side} Focused roots${missing}`);
    else services.setStatus(action.rootNodeIds.length
      ? `Removed ${label} from Compare ${side} Focused roots`
      : `Cleared Compare ${side} Focused roots`);
  }

  function addSelectedAsFocusedRoot() {
    if (readAnalysisTarget()) return;
    if (state.compare.active) return changeSelectedCompareRoot("add");
    const node = getSelectedSingleCell();
    const rootId = node?.id || focusedNetRootId(selectedFocusedRootNet(state.graph, state.selectedNet));
    if (!rootId || state.focusedRootNodeIds.includes(rootId)) return;
    const requestId = ++state.selectionFocusRequestId;
    return runSingleFocusedCommand({
      type: "focus.add",
      objectRef: node
        ? services.singleViewSession.objectRefForNode(node)
        : services.singleViewSession.objectRefForNet(state.selectedNet)
    }, {
      onRejected: () => services.setStatus("Focused root limit reached"),
      onRendered: (graph) => {
        if (requestId !== state.selectionFocusRequestId || !state.focusedRootNodeIds.includes(rootId)) return;
        const positioned = node ? graph.nodes.find((item) => item.id === node.id) : null;
        if (positioned) services.setSelectedNode(positioned.id);
        services.setStatus(`Added Focused root: ${node?.label || `net ${state.selectedNet}`}`);
      }
    });
  }

  function removeSelectedFromFocusedRoots() {
    if (readAnalysisTarget()) return;
    if (state.compare.active) return changeSelectedCompareRoot("remove");
    const nodeId = state.selectedNodeId;
    const rootId = state.selectedNet ? focusedNetRootId(state.selectedNet) : nodeId;
    if (!rootId || !state.focusedRootNodeIds.includes(rootId)) return;
    const netName = focusedNetName(rootId);
    const fullNode = state.fullGraph?.nodes.find((node) => node.id === nodeId);
    if (!netName && !fullNode) return;
    return runSingleFocusedCommand({
      type: "focus.remove",
      objectRef: netName ? services.singleViewSession.objectRefForNet(netName) : services.singleViewSession.objectRefForNode(fullNode)
    }, {
      onAccepted: () => services.setStatus(state.focusedRootNodeIds.length ? "Removed selected Focused root" : "Cleared final Focused root")
    });
  }

  function clearFocusedRoots(requestedSide) {
    if (state.compare.active) {
      const side = ["left","right"].includes(requestedSide) ? requestedSide : getFocusedRootContext().side;
      const context = {side,roots:state.compare.focusedRootNodeIds[side],activeRootNodeId:state.compare.activeFocusedRootNodeId[side]};
      if (context.roots.length === 0) return;
      const results = [setCompareFocusedRootNodeIds(context.side, [])];
      const activeNodeId = context.activeRootNodeId;
      if (activeNodeId) syncCompareFocusedRootNode(context.side, activeNodeId, "clear", results);
      applyCompareFocusedEffects(context.side, results);
      services.setStatus(`Compare ${context.side} Focused roots cleared`);
      return;
    }
    if (state.focusedRootNodeIds.length === 0) return;
    return runSingleFocusedCommand({ type: "focus.clear" }, {
      onAccepted: () => services.setStatus("Focused roots cleared")
    });
  }

  function handleFocusedRootListClick(event) {
    if (state.compare.active) {
      handleCompareFocusedRootListClick(event);
      return;
    }
    const removeButton = event.target.closest?.("[data-focused-root-remove]");
    if (removeButton) {
      const nodeId = removeButton.dataset.focusedRootRemove;
      if (!state.focusedRootNodeIds.includes(nodeId)) return;
      const netName = focusedNetName(nodeId);
      const fullNode = state.fullGraph?.nodes.find((node) => node.id === nodeId);
      if (!netName && !fullNode) return;
      return runSingleFocusedCommand({
        type: "focus.remove",
        objectRef: netName ? services.singleViewSession.objectRefForNet(netName) : services.singleViewSession.objectRefForNode(fullNode)
      }, {
        onAccepted: () => services.setStatus(`Removed Focused root: ${netName ? `net ${netName}` : nodeId}`)
      });
    }
    const chip = event.target.closest?.("[data-focused-root-activate]");
    return activateSingleFocusedRoot(chip?.dataset.focusedRootActivate);
  }
  function activateSingleFocusedRoot(nodeId) {
    if (!state.focusedRootNodeIds.includes(nodeId)) return;
    const netName = focusedNetName(nodeId);
    const fullNode = state.fullGraph?.nodes.find((node) => node.id === nodeId);
    if (!netName && !fullNode) return;
    const result = services.singleViewSession.dispatch({
      type: "focus.activate",
      objectRef: netName ? services.singleViewSession.objectRefForNet(netName) : services.singleViewSession.objectRefForNode(fullNode)
    });
    const positioned = state.graph?.nodes.find((node) => node.id === nodeId);
    const requestId = ++state.selectionFocusRequestId;
    const activate = (graph = state.graph) => {
        if (requestId !== state.selectionFocusRequestId || state.activeFocusedRootNodeId !== nodeId) return;
        if (netName) {
          const edge = graph?.edges.find((item) => item.net === netName);
          if (edge) {
            services.focusPositionedEdge(edge, elements.mount, state.transform, services.setSingleTransform);
            services.applyTransform();
          }
          services.updateViewControls();
          services.setStatus(`Active Focused net root: ${netName}`);
          return;
        }
        const node = graph.nodes.find((item) => item.id === nodeId);
        if (!node) return;
        services.setSelectedNode(nodeId);
        services.focusPositionedCell(node, elements.mount, state.transform, services.setSingleTransform);
        services.applyTransform();
        services.updateViewControls();
        services.setStatus(`Active Focused root: ${node.label}`);
    };
    return executeViewEffects(result, {
      shouldCompute: !netName && !positioned,
      requireReady: true, isReady: () => services.singleViewSession.isWorkspaceReady(),
      compute: (callbacks) => services.renderCurrentModuleGraph(callbacks),
      onCommitted: activate,
      onUnchanged: activate
    });
  }

  function handleCompareFocusedRootListClick(event) {
    const context = getFocusedRootContext();
    const removeButton = event.target.closest?.("[data-focused-root-remove]");
    if (removeButton) {
      const nodeId = removeButton.dataset.focusedRootRemove;
      if (!context.roots.includes(nodeId)) return;
      const netName = focusedNetName(nodeId);
      if (netName) {
        applyCompareFocusedEffects(context.side, [setCompareFocusedRootNodeIds(context.side, context.roots.filter((id) => id !== nodeId))]);
        services.setStatus(`Removed Compare ${context.side} Focused net root: ${netName}`);
        return;
      }
      const results = [setCompareFocusedRootNodeIds(context.side, context.roots.filter((id) => id !== nodeId))];
      syncCompareFocusedRootNode(context.side, nodeId, "remove", results);
      applyCompareFocusedEffects(context.side, results);
      services.setStatus(`Removed Compare ${context.side} Focused root: ${nodeId}`);
      return;
    }
    const chip = event.target.closest?.("[data-focused-root-activate]");
    return activateCompareFocusedRoot(context, chip?.dataset.focusedRootActivate);
  }
  function activateCompareFocusedRoot(context, nodeId) {
    if (!context.roots.includes(nodeId)) return;
    const netName = focusedNetName(nodeId);
    if (netName) {
      const result = services.compareViewSessions.dispatch(context.side, {
        type: "focus.activate",
        objectRef: services.compareViewSessions.objectRef(context.side, "net", netName)
      });
      return executeViewEffects(result, {
        requireReady: true, isReady: () => services.compareViewSessions.isWorkspaceReady(),
        compute: ({ onRendered, ...callbacks }) => services.renderCompareGraphs({ ...callbacks, onCommitted: onRendered }),
        render: () => services.updateViewControls(),
        viewport: () => {
          const edge = state.compare.graphs[context.side]?.edges.find((item) => item.net === netName);
          if (!edge) return;
          const mount = context.side === "left" ? elements.leftMount : elements.rightMount;
          services.focusPositionedEdge(edge, mount, state.compare.transforms[context.side], (transform) => {
            services.setCompareTransform(context.side, transform, false);
          });
          services.applyCompareTransforms();
          services.selectCompareObject("net", netName, false, context.side);
        },
        onCommitted: () => services.setStatus(`Active Compare ${context.side} Focused net root: ${netName}`)
      });
    }
    const result = services.compareViewSessions.dispatch(context.side, {
      type: "focus.activate",
      objectRef: services.compareViewSessions.objectRef(context.side, "cell", nodeId)
    });
    return executeViewEffects(result, {
      requireReady: true, isReady: () => services.compareViewSessions.isWorkspaceReady(),
      compute: ({ onRendered, ...callbacks }) => services.renderCompareGraphs({ ...callbacks, onCommitted: onRendered }),
      render: () => services.updateViewControls(),
      viewport: () => {
        const node = state.compare.graphs[context.side]?.nodes.find((item) => item.id === nodeId);
        if (!node) return;
        const mount = context.side === "left" ? elements.leftMount : elements.rightMount;
        services.focusPositionedCell(node, mount, state.compare.transforms[context.side], (transform) => {
          services.setCompareTransform(context.side, transform, false);
        });
        services.applyCompareTransforms();
        services.selectCompareObject("cell", getCompareNodeName(node), false, context.side);
      },
      onCommitted: () => services.setStatus(`Active Compare ${context.side} Focused root: ${state.compare.graphs[context.side]?.nodes.find((item) => item.id === nodeId)?.label || nodeId}`)
    });
  }

  function updateFocusSelectedControl() {
    elements.focusSelectedButton.disabled = !readAnalysisTarget() && !canZoomNetlistSelection(state);
  }

  function handleFocusSelectedShortcut(event) {
    handleFocusShortcut(event, services.focusSelectedCell, !elements.focusSelectedButton.disabled);
  }

  function changeFocusedRoots(operation, ids, side, depths = {}) {
    const old = side ? state.compare.focusedRootNodeIds[side] : state.focusedRootNodeIds;
    if (operation === "activate") return side ? activateCompareFocusedRoot({side, roots:old,
      fullGraph:state.compare.fullGraphs[side]},ids[0]) : activateSingleFocusedRoot(ids[0]);
    const roots = operation === "remove" ? old.filter(id => !ids.includes(id)) :
      [...new Set([...(operation === "add" ? old : []), ...ids])];
    if (normalizeFocusedSelectionRoots(roots).length !== roots.length) {
      const message = side ? compareRootResult(side, { rejected: true }).message : "Focused root limit exceeded";
      throw Object.assign(new Error(message), {code:"FOCUS_LIMIT"});
    }
    const active = operation === "remove" ? roots[0] : ids.at(-1);
    if (side) {
      const results = [setCompareFocusedRootNodeIds(side, roots, active)];
      if (operation === "replace") syncCompareFocusedRootNode(side, null, "clear", results);
      for (const id of ids) {
        if (focusedNetName(id)) continue;
        const matched = syncCompareFocusedRootNode(side, id, operation === "remove" ? "remove" : "add", results);
        if (matched?.rejected) throw Object.assign(new Error(matched.message), { code: "FOCUS_LIMIT" });
      }
      return stageCompareRoots(state.compare, services, side, results, undefined, depths);
    }
    if (!roots.length) return runSingleFocusedCommand({type:"focus.clear"});
    const refs = roots.map(id => focusedNetName(id) ? services.singleViewSession.objectRefForNet(focusedNetName(id)) :
      services.singleViewSession.objectRefForNode(state.fullGraph?.nodes.find(node => node.id === id)));
    if (refs.some(ref => !ref)) throw Object.assign(new Error("Focused object no longer exists"), {code:"OBJECT_NOT_FOUND"});
    return runSingleFocusedCommand({ type:"focus.replace", objectRefs:refs, activeObjectRef:refs[roots.indexOf(active)], ...depths });
  }

  return Object.freeze({ changeFocusedRoots, getSelectedSingleCell, getFocusedRootContext, setCompareFocusedRootNodeIds,
    syncCompareFocusedRootNode, setSelectedAsFocusedRoot, addSelectedAsFocusedRoot, removeSelectedFromFocusedRoots,
    clearFocusedRoots, handleFocusedRootListClick, handleFocusedRootsFilter, renderFocusedRootList,
    updateFocusSelectedControl, handleFocusSelectedShortcut });
}

export const focusedRootsPorts = Object.freeze({
  historyActions: {
    "setSelectedAsFocusedRoot": "Set Focused root",
    "addSelectedAsFocusedRoot": "Add Focused root",
    "removeSelectedFromFocusedRoots": "Remove Focused root",
    "clearFocusedRoots": "Clear Focused roots",
    "handleFocusedRootListClick": "Change Focused roots"
  },
  state: [
    "activeFocusedRootNodeId", "compare", "currentModule", "focusedRootNodeIds", "focusedRootRefs",
    "fullGraph", "graph", "occurrenceContext", "selectedNet", "selectedNodeId",
    "selectionFocusRequestId", "transform", "viewMode"
  ],
  elements: [
    "focusSelectedButton", "focusedRootCount", "focusedRootsList", "leftMount", "mount", "rightMount"
  ],
  services: [
    "SEARCH_FIRST_NODE_THRESHOLD", "applyCompareTransforms", "applyTransform", "compareViewSessions",
    "focusPositionedCell", "focusPositionedEdge", "focusSelectedCell", "renderCompareGraphs",
    "renderCurrentModuleGraph", "selectCompareObject", "setCompareTransform", "setSelectedNode",
    "setSingleTransform", "setSingleViewMode", "setStatus", "singleViewSession", "updateViewControls"
  ]
});
