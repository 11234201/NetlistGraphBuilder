import { getCompareNodeName, getCompareNodeSelectionKind } from "../domains/netlist/compare_objects.js";
import { runFocusedViewCommand } from "../application/focused_view_command.js";
import { navigateFocusedView } from "./navigation_focus.js";
import { executeViewEffects } from "../application/view_effects.js";
import { findGraphNetEdges, findGraphNodeById, findGraphNodesByName, findGraphPinSelection, graphTerminalPorts,
  normalizeSignalRange } from "../domains/netlist/graph_object_refs.js";
import { writeProcessLogSafely } from "./processLog.js";

// Legacy workbench adapter. State and elements are restricted ports supplied
// by the composition root; peer actions are explicit, late-bound services.
export function createSelectionNavigationController({ state, elements, services, activity, connectionScope }) {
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

    const kind = button.dataset.selectionTargetKind;
    const target = kind === "net"
      ? { kind, name: button.dataset.selectionTargetName }
      : { kind, id: button.dataset.selectionTargetId };
    let parseError;
    if (kind === "node" && button.dataset.selectionTargetTerminal) target.terminalId = button.dataset.selectionTargetTerminal;
    try {
      if (button.dataset.selectionTargetModule) {
        target.moduleName = button.dataset.selectionTargetModule;
        target.rootModuleName = button.dataset.selectionTargetRootModule || target.moduleName;
        target.occurrencePath = JSON.parse(button.dataset.selectionTargetOccurrence || "[]");
      }
      if (button.dataset.selectionTargetSignalRange) {
        target.signalRange = normalizeSignalRange(JSON.parse(button.dataset.selectionTargetSignalRange));
        if (!target.signalRange) throw new TypeError("Invalid connection range");
      }
    } catch (error) { parseError = error; }
    if ((kind === "net" && !target.name) || (kind === "node" && !target.id)) return;

    event.preventDefault();
    const side = state.compare.active ? state.compare.selectedSide : null;
    if (connectionScope && !connectionScope.accept(button, side, target, parseError)) return;
    if (parseError || target.moduleName && !Array.isArray(target.occurrencePath)) return;
    return state.compare.active ? navigateCompareSelectionTarget(target, side) : navigateSingleSelectionTarget(target);
  }

  function navigateSingleSelectionTarget(target) {
    if (selectionTargetChangesHierarchyContext(target)) {
      return services.runViewHistoryTransaction({ label: "Open hierarchy connection" }, () => {
        if (activity) return replaceFocusWithSelectionTarget(target, true);
        if (target.kind === "net") {
          services.selectModule(target.moduleName, {
            rootModuleName: target.rootModuleName,
            occurrencePath: target.occurrencePath,
            deferRender: true
          });
          replaceFocusWithSelectionTarget(target);
          return;
        }
        services.selectModule(target.moduleName, {
          rootModuleName: target.rootModuleName,
          occurrencePath: target.occurrencePath,
          onRendered: () => replaceFocusWithSelectionTarget(target)
        });
      });
    }
    if (outsidePath(state.graph, target)) { services.setStatus("Connection outside Show Path"); return; }
    if (focusSingleSelectionTarget(target)) return;
    if (!selectionTargetExists(state.fullGraph, target)) {
      services.setStatus("Connected object is no longer available in this module");
      return;
    }

    if (target.kind === "net") {
      setSelectedNet(target.name);
      services.setStatus("Connected net is outside the current Focused view");
      return;
    }

    const fullNode = findGraphNodeById(state.fullGraph, target.id);
    if (!acceptTerminal(fullNode, target)) return;
    if (state.viewMode !== "focused" || fullNode?.kind !== "cell") {
      services.setStatus("Connected node is outside the current view; use Whole to reveal it");
      return;
    }

    return navigateFocusedView(activity, services, state.fullGraph, {
      command: {
        type: "selection.reveal",
        objectRef: services.singleViewSession.objectRefForNode(fullNode),
        visibleObjectKeys: services.singleViewSession.visibleObjectKeys(),
        replaceActiveWhenFull: true
      },
      dispatch: (command) => services.singleViewSession.dispatch(command),
      readGraph: () => state.graph,
      isReady: () => services.singleViewSession.isWorkspaceReady(),
      resetViewport: () => {},
      rebuild: (options) => services.renderCurrentModuleGraph(options),
      onRejected: () => services.setStatus("Connected cell could not be added to the current Focused roots"),
      onAccepted: () => {
        services.updateViewControls();
        services.setStatus("Opening connected cell in Focused view…");
      },
      onRendered: (graph) => {
        const node = graph.nodes.find((item) => item.id === fullNode.id);
        if (node && !acceptTerminal(node, target)) return;
        if (node) selectConnectedNode(node, target);
        else setSelectedNode(null);
        if (!node) {
          services.setStatus("Connected cell is outside the current view");
          return;
        }
        services.centerGraphPoint({
          x: node.x + node.width / 2,
          y: node.y + node.height / 2
        }, node.width);
        services.setStatus(connectionStatus(node, target));
      }
    });
  }

  function selectionTargetChangesHierarchyContext(target) {
    if (!target.moduleName) return false;
    const currentRootModuleName = state.occurrenceContext?.rootModuleName || state.currentModule?.name || null;
    const currentOccurrencePath = state.occurrenceContext?.occurrencePath || [];
    const targetOccurrencePath = Array.isArray(target.occurrencePath) ? target.occurrencePath : [];
    return target.moduleName !== state.currentModule?.name ||
      (target.rootModuleName || target.moduleName) !== currentRootModuleName ||
      !services.sameOccurrencePath(currentOccurrencePath, targetOccurrencePath);
  }

  function replaceFocusWithSelectionTarget(target, switchModule = false) {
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
    if (switchModule) {
      return services.selectModule(target.moduleName, {
        rootModuleName: target.rootModuleName, occurrencePath: target.occurrencePath,
        navigationFocus: { target, replace: true },
        onWorkspaceCommit: (_workspace, context) => { requestContext = context; },
        onRendered: finish
      });
    }
    const node = target.kind === "node"
      ? state.fullGraph?.nodes.find((item) => item.id === target.id)
      : null;
    const objectRef = target.kind === "net"
      ? services.singleViewSession.objectRefForNet(target.name)
      : node ? services.singleViewSession.objectRefForNode(node) : null;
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
      if (target.kind === "net") {
        const edge = findGraphNetEdges(graph, target.name)[0];
        const endpoint = graph.nodes.find((item) => item.kind === "cell" && item.isFocusedNetEndpoint)
          || graph.nodes.find((item) => item.isFocusedNetEndpoint);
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
        else if (endpoint) services.centerGraphPoint({
          x: endpoint.x + endpoint.width / 2, y: endpoint.y + endpoint.height / 2
        }, endpoint.width);
      } else {
        const positioned = findGraphNodeById(graph, target.id);
        setSelectedNode(positioned ? target.id : null, false);
        if (positioned) services.centerGraphPoint({ x: positioned.x + positioned.width / 2, y: positioned.y + positioned.height / 2 }, positioned.width);
      }
      services.setStatus(status);
    }
  }

  function acceptTerminal(node, target) {
    if (!target.terminalId || graphTerminalPorts(node, target.terminalId).length) return true;
    services.setStatus("The connected pin is no longer available. Select the object again.");
    return false;
  }

  function selectConnectedNode(node, target) {
    const ref = target.terminalId && services.singleViewSession.objectRefForNode(node);
    setSelectedNode(target.id, true, ref ? { objectRef: { ...ref, terminalId: target.terminalId } } : {});
  }

  function focusSingleSelectionTarget(target) {
    if (target.kind === "net") {
      const edge = findGraphNetEdges(state.graph, target.signalRange || target.name)[0];
      if (!edge && !state.graph?.unroutedNets?.includes(target.name)) return false;
      setSelectedNet(target.name);
      if (edge) services.centerGraphPoint(services.getEdgeCenter(edge));
      services.setStatus(`Connected net: ${target.signalRange ? target.name : edge?.label || target.name}`);
      return true;
    }

    const node = findGraphNodeById(state.graph, target.id);
    if (!node) return false;
    if (!acceptTerminal(node, target)) return true;
    selectConnectedNode(node, target);
    services.centerGraphPoint({
      x: node.x + node.width / 2,
      y: node.y + node.height / 2
    }, node.width);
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
    "logProcess", "runViewHistoryTransaction", "sameOccurrencePath", "schematicSelectionController",
    "selectCompareObject", "selectModule", "setSingleTransform", "setStatus", "singleViewSession",
    "updateViewControls"
  ]
});
