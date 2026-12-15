import { readInspectionTarget, sameOccurrence } from "./inspection_targets.js";
import { getCompareNodeName, getCompareNodeSelectionKind } from "../domains/netlist/compare_objects.js";
import { runFocusedViewCommand } from "../application/focused_view_command.js";
import { navigateFocusedView } from "./navigation_focus.js";
import { executeViewEffects } from "../application/view_effects.js";
import { findGraphNetEdges, findGraphNodeById, findGraphNodesByName, findGraphPinSelection, graphTerminalPorts,
  isHiddenOutputRange } from "../domains/netlist/graph_object_refs.js";
import { writeProcessLogSafely } from "./processLog.js";

// Legacy workbench adapter. State and elements are restricted ports supplied
// by the composition root; peer actions are explicit, late-bound services.
export function createSelectionNavigationController({ state, elements, services, activity, connectionScope, compareSearch }) {
  function handleSingleNodeSelection(nodeId, selection = {}) {
    const node = state.graph?.nodes.find((item) => item.id === nodeId)
      || state.fullGraph?.nodes.find((item) => item.id === nodeId)
      || null;
    const objectRef = selection.objectRef || (node ? services.singleViewSession.objectRefForNode(node) : null);
    const result = services.singleViewSession.dispatch(objectRef ? {
      type: "selection.set",
      objectRef
    } : { type: "selection.clear" });
    const render = () => { services.renderSelection(node); services.updateViewControls(); };
    executeViewEffects(result, { render, onUnchanged: render });
  }

  function handleSingleNetSelection(netName) {
    const result = services.singleViewSession.dispatch(netName ? {
      type: "selection.set",
      objectRef: services.singleViewSession.objectRefForNet(netName)
    } : { type: "selection.clear" });
    const render = () => {
      if (netName) services.renderNetSelection(netName);
      else services.renderSelection(null);
      services.updateViewControls();
    };
    executeViewEffects(result, { render, onUnchanged: render });
  }

  function setSelectedNode(nodeId, shouldRecord = true, selection = {}) {
    state.selectionFocusRequestId += 1;
    const displayNodeId = findGraphNodeById(state.graph, nodeId)?.id || nodeId;
    const objectRef = selection.objectRef;
    const displayNodeIds = objectRef ? findGraphNodesByName(state.graph, objectRef.kind, objectRef.localId, objectRef.occurrencePath).map(node => node.id) : [displayNodeId];
    const pin = objectRef?.terminalId ? findGraphPinSelection(state.graph, displayNodeId, objectRef.terminalId) : undefined;
    services.schematicSelectionController.selectNode(nodeId, { displayNodeId, displayNodeIds, selection, ...(pin && { pin }) });
    if (shouldRecord) services.commitViewHistory();
  }

  function setSelectedNet(netName, shouldRecord = true) {
    state.selectionFocusRequestId += 1;
    services.schematicSelectionController.selectNet(netName, { edgeIds: findGraphNetEdges(state.graph, netName).map(edge => edge.id) });
    if (shouldRecord) services.commitViewHistory();
  }

  function clearSchematicSelection() {
    services.schematicSelectionController.clearDomSelection();
  }

  function handleSelectionNavigationClick(event) {
    const button = event.target.closest?.("[data-selection-target-kind]");
    if (!button) return;

    const side = state.compare.active ? state.compare.selectedSide : null;
    event.preventDefault();
    let target;
    try { target = readInspectionTarget(button.dataset); }
    catch (error) {
      connectionScope?.accept(button, side, {
        moduleName: button.dataset.selectionTargetModule, name: button.dataset.selectionTargetName
      }, error);
      return;
    }
    if (!target || connectionScope && !connectionScope.accept(button, side, target)) return;
    return state.compare.active ? navigateCompareSelectionTarget(target, side) : navigateSingleSelectionTarget(target);
  }

  function navigateSingleSelectionTarget(target) {
    if (selectionTargetChangesHierarchyContext(target)) {
      // Parent bindings identify a net. Node ids belong to the current graph.
      if (target.kind !== "net") return services.setStatus("Open the source module to follow this connection");
      return services.runViewHistoryTransaction({ label: "Open hierarchy connection" },
        () => replaceFocusWithSelectionTarget(target));
    }
    if (outsidePath(state.graph, target)) { services.setStatus("Connection outside Show Path"); return; }
    if (focusSingleSelectionTarget(target)) return;
    if (!selectionTargetExists(state.fullGraph, target)) {
      services.setStatus("Connected object is no longer available in this module");
      return;
    }

    const hiddenNet = target.kind === "net" && isHiddenOutputRange(state.graph, target.name);
    if (target.kind === "net" && !hiddenNet) {
      setSelectedNet(target.name);
      services.setStatus("Connected net is outside the current Focused view");
      return;
    }

    const fullNode = hiddenNet ? null : findGraphNodeById(state.fullGraph, target.id);
    if (!acceptTerminal(fullNode, target)) return;
    if (!hiddenNet && (state.viewMode !== "focused" || fullNode?.kind !== "cell")) {
      services.setStatus("Connected node is outside the current view; use Whole to reveal it");
      return;
    }

    const kind = hiddenNet ? "net" : "cell";
    return navigateFocusedView(activity, services, state.fullGraph, {
      command: {
        type: "selection.reveal",
        objectRef: hiddenNet ? services.singleViewSession.objectRefForNet(target.name) : services.singleViewSession.objectRefForNode(fullNode),
        visibleObjectKeys: services.singleViewSession.visibleObjectKeys(),
        replaceActiveWhenFull: true
      },
      dispatch: (command) => services.singleViewSession.dispatch(command),
      readGraph: () => state.graph,
      isReady: () => services.singleViewSession.isWorkspaceReady(),
      resetViewport: () => {},
      rebuild: (options) => services.renderCurrentModuleGraph(options),
      onRejected: () => services.setStatus(`Connected ${kind} could not be added to the current Focused roots`),
      onAccepted: () => {
        services.updateViewControls();
        services.setStatus(`Opening connected ${kind} in Focused view…`);
      },
      onRendered: (graph) => {
        if (focusSingleSelectionTarget(target, graph)) return;
        setSelectedNode(null);
        services.setStatus(`Connected ${kind} is outside the current view`);
      }
    });
  }

  function selectionTargetChangesHierarchyContext(target) {
    if (!target.moduleName) return false;
    return !sameOccurrence(target, {
      moduleName: state.currentModule?.name,
      rootModuleName: state.occurrenceContext?.rootModuleName || state.currentModule?.name,
      occurrencePath: state.occurrenceContext?.occurrencePath || []
    });
  }

  function replaceFocusWithSelectionTarget(target) {
    let requestContext = null;
    const report = (level, message, code, outcome, error = null, nodeId = null) => {
      const session = services.singleViewSession.readState();
      writeProcessLogSafely(services.logProcess, level, "navigation", message, {
        operation: "navigation.hierarchy.parent", code, view: "single",
        documentId: session.documentId, sessionId: session.sessionId, sessionRevision: session.sessionRevision,
        moduleName: target.moduleName, occurrencePath: target.occurrencePath,
        netName: target.name, ...requestContext, outcome,
        ...(nodeId ? { nodeId } : {}), ...(error ? { error } : {})
      });
    };
    const destination = { rootModuleName: target.rootModuleName, occurrencePath: target.occurrencePath };
    if (activity) {
      return services.selectModule(target.moduleName, {
        ...destination,
        navigationFocus: { target, replace: true },
        onWorkspaceCommit: (_workspace, context) => { requestContext = context; },
        onRendered: finish
      });
    }
    services.selectModule(target.moduleName, { ...destination, deferRender: true });
    const objectRef = services.singleViewSession.objectRefForNet(target.name);
    if (!objectRef) {
      services.setStatus("Connected hierarchy object is unavailable");
      return;
    }
    return runFocusedViewCommand({
      command: { type: "focus.replace", objectRefs: [objectRef], activeObjectRef: objectRef },
      dispatch: (command) => services.singleViewSession.dispatch(command),
      readGraph: () => state.graph,
      isReady: () => services.singleViewSession.isWorkspaceReady(),
      resetViewport: () => services.setSingleTransform({ x: 0, y: 0, scale: 1 }, { fitNext: true }),
      rebuild: (options) => services.renderCurrentModuleGraph({
        ...options,
        onWorkspaceCommit: (workspace, context) => {
          requestContext = context;
          options.onWorkspaceCommit?.(workspace, context);
        }
      }),
      onRendered: finish
    });

    function finish(graph) {
      let status = `Focused connected object in ${state.currentModule.displayName}`;
      const edge = findGraphNetEdges(graph, target.name)[0];
      const endpoint = !edge && (graph.nodes.find(item => item.kind === "cell" && item.isFocusedNetEndpoint)
        || graph.nodes.find(item => item.isFocusedNetEndpoint));
      if (edge || graph.unroutedNets?.includes(target.name)) setSelectedNet(target.name, false);
      else if (endpoint) {
        setSelectedNode(endpoint.id, false);
        const endpointType = endpoint.kind === "cell" ? "instance" : "endpoint";
        status = `Focused parent ${endpointType} ${endpoint.label}; ${target.name} has no drawn connection`;
        report("warning", "Parent net has no drawable segment; focused its connected endpoint",
          "hierarchy.parent-net-without-edge", `parent-${endpointType}-focused`, null, endpoint.id);
      } else {
        setSelectedNode(null, false);
        const error = new Error("Parent connection has no available endpoint");
        report("error", error.message, "hierarchy.parent-target-unavailable", "target-unavailable", error);
        services.setStatus(error.message);
        return;
      }
      if (edge) services.centerGraphPoint(services.getEdgeCenter(edge));
      else if (endpoint) centerNode(endpoint);
      services.setStatus(status);
    }
  }

  function centerNode(node) {
    services.centerGraphPoint({ x: node.x + node.width / 2, y: node.y + node.height / 2 }, node.width);
  }

  function acceptTerminal(node, target) {
    if (!target.terminalId || graphTerminalPorts(node, target.terminalId).length) return true;
    services.setStatus("The connected pin is no longer available. Select the object again.");
    return false;
  }

  function focusSingleSelectionTarget(target, graph = state.graph) {
    if (target.kind === "net") {
      const edge = findGraphNetEdges(graph, target.signalRange || target.name)[0];
      if (!edge && !graph?.unroutedNets?.includes(target.name)) return false;
      setSelectedNet(target.name);
      if (edge) services.centerGraphPoint(services.getEdgeCenter(edge));
      services.setStatus(`Connected net: ${target.signalRange ? target.name : edge?.label || target.name}`);
      return true;
    }

    const node = findGraphNodeById(graph, target.id);
    if (!node) return false;
    if (!acceptTerminal(node, target)) return true;
    const ref = target.terminalId && services.singleViewSession.objectRefForNode(node);
    setSelectedNode(target.id, true, ref ? { objectRef: { ...ref, terminalId: target.terminalId } } : {});
    centerNode(node);
    services.setStatus(connectionStatus(node, target));
    return true;
  }

  function selectionTargetExists(graph, target) {
    if (target.kind === "net") return findGraphNetEdges(graph, target.signalRange || target.name).length > 0 ||
      Boolean(graph?.unroutedNets?.includes(target.name));
    return Boolean(findGraphNodeById(graph, target.id));
  }

  function navigateCompareSelectionTarget(target, side = state.compare.selectedSide) {
    if (!side) return;
    const graph = state.compare.graphs[side];
    if (target.moduleName) {
      if (!connectionScope) { services.setStatus("Connection scope unavailable"); return; }
      const navigation = connectionScope.compare(target, side);
      if (navigation !== null) return navigation;
    }
    if (outsidePath(graph, target)) { services.setStatus("Connection outside Show Path"); return; }
    if (target.kind === "net") {
      if (!selectionTargetExists(graph, target)) {
        if (compareSearch && isHiddenOutputRange(graph, target.name)) return compareSearch.revealConnection(target, side);
        services.setStatus("Connected net is outside the current compare cone");
        return;
      }
      services.selectCompareObject("net", target.name, true, side);
      services.setStatus(`Connected net: ${target.name}`);
      return;
    }

    const node = findGraphNodeById(graph, target.id);
    if (!node) {
      services.setStatus("Connected node is outside the current compare cone");
      return;
    }
    const kind = getCompareNodeSelectionKind(node);
    const member = node.logicalPorts?.find(port => port.id === target.id);
    const name = member?.name || getCompareNodeName(node);
    if (!acceptTerminal(node, target)) return;
    if (target.terminalId) {
      services.selectCompareObject(kind, name, true, side, true, { terminalId: target.terminalId });
    } else services.selectCompareObject(kind, name, true, side);
    services.setStatus(connectionStatus(node, target));
  }

  return Object.freeze({ handleSingleNodeSelection, handleSingleNetSelection, setSelectedNode, setSelectedNet, clearSchematicSelection, handleSelectionNavigationClick, navigateSingleSelectionTarget, selectionTargetChangesHierarchyContext, replaceFocusWithSelectionTarget, focusSingleSelectionTarget, selectionTargetExists, navigateCompareSelectionTarget });
}

function connectionStatus(node, target) {
  const label = `Connected ${node.kind}: ${node.label}`;
  if (node.kind !== "cell") return label;
  const port = graphTerminalPorts(node, target.terminalId)[0];
  if (!port) return label + " (cell only)";
  const shared = port.logicalPins?.length > 1 ? ` (shared pin ${port.pin})` : "";
  return label + " · " + target.terminalId + shared;
}

function outsidePath(graph, target) {
  const path = graph?.path;
  if (!path) return false;
  if (target.kind !== "net") return !(path.nodeIds.has(target.id) || path.logicalNodeIds?.has(target.id));
  if (target.signalRange) return !findGraphNetEdges(graph, target.signalRange).some(edge => path.edgeIds.has(edge.id));
  return !(path.nets.has(target.name) || graph.edges.some(edge =>
    edge.busAdapterNodeId && edge.net === target.name && path.edgeIds.has(edge.id)));
}

export const selectionNavigationPorts = Object.freeze({
  historyActions: {
    "handleSelectionNavigationClick": "Open connected object",
    "navigateSingleSelectionTarget": "Open connected object",
    "navigateCompareSelectionTarget": "Open connected object"
  },
  state: [
    "compare", "currentModule", "fullGraph", "graph", "occurrenceContext", "selectionFocusRequestId",
    "viewMode"
  ],
  elements: [

  ],
  services: [
    "renderSelection", "renderNetSelection", "centerGraphPoint", "getEdgeCenter", "commitViewHistory", "renderCurrentModuleGraph",
    "logProcess", "runViewHistoryTransaction", "schematicSelectionController",
    "selectCompareObject", "selectModule", "setSingleTransform", "setStatus", "singleViewSession",
    "updateViewControls"
  ]
});
