import { getViewportHost } from "../ui/viewport_host.js";
import { resolveSearchTargetAction, findSearchTargetNode, isSearchTargetInPath, resolveSearchDeclaration, netFocusIssue } from "./searchLocatePolicy.js";
import { getReadableObjectScale } from "../ui/viewport.js";
import { navigateFocusedView } from "./navigation_focus.js";
import { cancelCanvasGestures } from "../ui/canvas_gesture_lifecycle.js";
import { findGraphNetEdges, findGraphNodeById } from "../domains/netlist/graph_object_refs.js";
import { providerNavigation } from "./provider_navigation.js";
import { getProviderModuleSource } from "../domains/netlist/provider_source_registry.js";

// Legacy workbench adapter. State and elements are restricted ports supplied
// by the composition root; peer actions are explicit, late-bound services.
export function createSearchNavigationController({ state, elements, services, activity, compareSearch,
  acceptExpressionResult = () => true, reportNetFocusFailure }) {
  function supersedeNavigation() {
    const pending = activity?.snapshot().foreground;
    if (pending?.operation === "navigation.module" || pending?.operation === "navigation.focus") {
      activity.cancel(pending.activityId);
    }
  }

  function outsidePath(result) {
    const path = state.graph?.moduleName === result?.moduleName && state.graph?.path;
    if (path && result?.target && result.target.kind !== "module") return !isSearchTargetInPath(result.target, state.graph);
    return Boolean(result?.outsidePath && state.currentModule?.name !== result?.moduleName);
  }

  function selectLocatedNode(node, fullNode, target, shouldRecord) {
    const source = fullNode || node;
    if (target.kind === "port" && source.ref?.parentName === target.name) {
      const objectRef = services.singleViewSession.objectRefForNode({ ...source,
        ref: { ...source.ref, name: target.name, parentName: undefined } });
      // The first logical bit may be outside the displayed part of a port.
      services.setSelectedNode(findGraphNodeById(state.graph, source.id) ? source.id : node.id, shouldRecord, { objectRef });
    } else if (shouldRecord === undefined) services.setSelectedNode(source.id);
    else services.setSelectedNode(source.id, shouldRecord);
  }

  function inCurrentModule(result) {
    const target = resolveSearchDeclaration(result.target, state.fullGraph);
    if (target === result.target) return result;
    return { ...result, target, objectRef: result.objectRef && { ...result.objectRef, localId: target.name } };
  }

  function activateSearchResult(result) {
    if (compareSearch?.handle(result, false)) return;
    if (result?.providerObjectRef) {
      const source = getProviderModuleSource(state.currentModule);
      if (!source?.capabilities.includes("searchObjects") || result.documentId !== source.documentId || result.sourceRevision !== source.info.sourceRevision) {
        services.setStatus("Live search scope changed. Search again to open this object.");
        return;
      }
      const { providerObjectRef: target, ...local } = result;
      if (!source.lazy) return services.selectModule(target.moduleName, { rootModuleName: result.rootModuleName,
        occurrencePath: target.occurrencePath, navigationFocus: { target: result.target, replace: true },
        onRendered: () => activateSearchResult(local) });
      const { moduleName, ...options } = providerNavigation(state.currentModule, {
        rootModuleName: result.rootModuleName, occurrence: target.occurrencePath,
        ...(target.kind === "module" ? { moduleName: target.moduleName } : { target }) });
      return services.selectModule(moduleName, { ...options, onRendered: () => activateSearchResult(local) });
    }
    if (result?.target?.kind === "expression" && !acceptExpressionResult(result)) { services.setStatus("Expression search scope changed. Search again in the active module."); return; }
    if (outsidePath(result)) { services.setStatus("Outside Show Path · Add as start or end to edit the query."); return; }
    if (!result) {
      return;
    }
    if (state.currentModule?.name !== result.moduleName) {
      services.selectModule(result.moduleName, { navigationFocus: { target: result.target },
        onRendered: () => activateSearchResult(inCurrentModule(result)) });
      return;
    }

    supersedeNavigation();
    elements.searchResults.hidden = true;
    const target = result.target;
    if (target.kind === "module") {
      services.setSelectedNode(null);
      services.setStatus(`Search: module ${result.label}`);
      return;
    }
    if (target.kind === "net") {
      // Projection metadata contains only nets hidden inside this view.
      if (state.graph?.unroutedNets?.includes(target.name)) {
        services.setSelectedNet(target.name);
        services.setStatus(`Search: net ${result.label} is not routed; enable Route net in Selection to restore`);
        return;
      }
      const action = resolveSearchTargetAction(target, state.graph, state.fullGraph);
      const edge = findGraphNetEdges(state.graph, target.signalRange || target.name)[0];
      if (action === "locate" && edge) {
        services.setSelectedNet(target.name, false);
        centerGraphPoint(getEdgeCenter(edge));
        services.setStatus(`Search: net ${result.label}`);
        return;
      }
      const fullEdge = findGraphNetEdges(state.fullGraph, target.signalRange || target.name)[0];
      if (action === "focus" && fullEdge) {
        revealSearchTarget(result.objectRef || services.singleViewSession.objectRefForNet(target.name), () => {
          const positioned = findGraphNetEdges(state.graph, target.signalRange || target.name)[0];
          services.setSelectedNet(target.name, false);
          if (positioned) centerGraphPoint(getEdgeCenter(positioned));
          services.setStatus(`Focused search net ${result.label}`);
        });
        return;
      }
      // A search hit that is not in the positioned graph must never become a
      // dangling selection.  The full graph is the source of truth for whether
      // the target can be promoted into a Focused root; otherwise leave the
      // current selection untouched and report that the target is unavailable.
      services.setStatus(fullEdge
        ? `Search: net ${result.label} could not be focused`
        : `Search: net ${result.label} is unavailable in the current graph`);
      return;
    }

    const fullNode = findSearchTargetNode(target, state.fullGraph);
    if ((["cell", "expression"].includes(target.kind) || (state.graph?.path && target.kind === "port")) && fullNode) {
      const action = state.graph?.path && target.kind === "port" && !findSearchTargetNode(target, state.graph) ? "focus"
        : resolveSearchTargetAction(target, state.graph, state.fullGraph);
      const positioned = action === "locate" ? findSearchTargetNode(target, state.graph) : null;
      if (action === "locate" && positioned) {
        selectLocatedNode(positioned, fullNode, target, false);
        centerGraphPoint({ x: positioned.x + positioned.width / 2, y: positioned.y + positioned.height / 2 }, positioned.width);
        services.setStatus(`Search: ${result.kind} ${result.label}`);
        return;
      }
      if (action === "focus") revealSearchTarget(result.objectRef || services.singleViewSession.objectRefForNode(fullNode), () => {
        const positioned = findGraphNodeById(state.graph, fullNode.id);
        if (positioned) selectLocatedNode(positioned, fullNode, target, false);
        else services.setSelectedNode(null, false);
        if (positioned) centerGraphPoint({ x: positioned.x + positioned.width / 2, y: positioned.y + positioned.height / 2 }, positioned.width);
        services.setStatus(`Focused ${result.label}: fanin ${state.faninDepth}, fanout ${state.fanoutDepth}`);
      });
      if (action !== "focus") services.setStatus(`Search: ${result.label} is unavailable in the current graph`);
      return;
    }
    const node = findSearchTargetNode(target, state.graph);
    if (!node) {
      services.setStatus(`Search: ${result.kind} ${result.label} is unavailable in the current graph`);
      return;
    }
    selectLocatedNode(node, fullNode, target);
    if (node) {
      centerGraphPoint({
        x: node.x + node.width / 2,
        y: node.y + node.height / 2
      }, node.width);
    }
    services.setStatus(`Search: ${result.kind} ${result.label}`);
  }

  function revealSearchTarget(objectRef, onRendered) {
    return navigateFocusedView(activity, services, state.fullGraph, {
      command: { type: "selection.reveal", objectRef,
        visibleObjectKeys: services.singleViewSession.visibleObjectKeys() },
      dispatch: (command) => services.singleViewSession.dispatch(command),
      readGraph: () => state.graph,
      isReady: () => services.singleViewSession.isWorkspaceReady(),
      resetViewport: () => services.setSingleTransform({ x: 0, y: 0, scale: 1 }, { fitNext: true }),
      rebuild: (options) => services.renderCurrentModuleGraph(options),
      onRejected: () => services.setStatus("Search target could not be added to Focused roots"),
      onRendered
    });
  }

  function canFocusNet(result, fullGraph) {
    let issue;
    try { issue = netFocusIssue(result, fullGraph); }
    catch (error) {
      if (error?.name !== "AbortError") {
        reportNetFocusFailure?.(error, result.moduleName);
        services.setStatus("Could not check net connections. See Process Log.");
      }
      return false;
    }
    if (issue) services.setStatus(`Search ${result.moduleName}: ${issue}`);
    return !issue;
  }

  function addSearchResultToFocus(result) {
    if (compareSearch?.handle(result, true)) return;
    if (result?.target?.kind === "expression" && !acceptExpressionResult(result)) { services.setStatus("Expression search scope changed. Search again in the active module."); return; }
    if (outsidePath(result)) { services.setStatus("Outside Show Path · Add as start or end to edit the query."); return; }
    if (!result || !["cell", "expression", "net"].includes(result.target?.kind)) return;
    const net = result.target.kind === "net";
    if (state.currentModule?.name !== result.moduleName) {
      services.selectModule(result.moduleName, { navigationFocus: { target: result.target, add: true },
        // Only the candidate has the destination graph. Reject empty nets
        // before the module, camera or history changes.
        acceptWorkspace: net ? ({ fullGraph }) => canFocusNet(result, fullGraph) : undefined,
        onRendered: () => addSearchResultToFocus(inCurrentModule(result)) });
      return;
    }
    const fullNode = net ? null : findSearchTargetNode(result.target, state.fullGraph);
    if (net ? !canFocusNet(result, state.fullGraph) : !fullNode) return;
    supersedeNavigation();
    elements.searchResults.hidden = true;
    return navigateFocusedView(activity, services, state.fullGraph, {
      command: { type: "focus.add", objectRef: result.objectRef || (fullNode
        ? services.singleViewSession.objectRefForNode(fullNode)
        : services.singleViewSession.objectRefForNet(result.target.name)) },
      dispatch: (command) => services.singleViewSession.dispatch(command),
      readGraph: () => state.graph,
      isReady: () => services.singleViewSession.isWorkspaceReady(),
      resetViewport: () => services.setSingleTransform({ x: 0, y: 0, scale: 1 }, { fitNext: true }),
      rebuild: (options) => services.renderCurrentModuleGraph(options),
      onRejected: () => services.setStatus("Focused root limit reached"),
      onUnchanged: () => {
        if (fullNode) services.setSelectedNode(fullNode.id);
        else services.setSelectedNet(result.target.name);
        services.setStatus(`${result.label} is already a Focused root`);
      },
      onRendered: (graph) => {
        const node = fullNode ? findGraphNodeById(graph, fullNode.id) : null;
        const edge = net ? findGraphNetEdges(graph, result.target.signalRange || result.target.name)[0] : null;
        if (node) {
          services.setSelectedNode(node.id, false);
          centerGraphPoint({ x: node.x + node.width / 2, y: node.y + node.height / 2 }, node.width);
        } else if (edge || graph.unroutedNets?.includes(result.target.name)) {
          services.setSelectedNet(result.target.name, false);
          if (edge) centerGraphPoint(getEdgeCenter(edge));
        }
        services.setStatus(`Added ${result.label} to ${state.focusedRootNodeIds.length} Focused roots`);
      }
    });
  }

  function centerGraphPoint(point, objectWidth = 100) {
    const host = getViewportHost(elements.mount);
    const viewBox = host?.getContentBounds(), viewport = host?.getViewportRect();
    if (!viewBox || !viewport || !point) {
      return;
    }
    cancelCanvasGestures(elements.mount);
    const scale = getReadableObjectScale({
      viewBoxWidth: viewBox.width,
      viewportWidth: viewport.width,
      viewBoxHeight: viewBox.height,
      viewportHeight: viewport.height,
      objectWidth,
      currentScale: state.transform.scale
    });
    services.setSingleTransform({
      x: (viewBox.x ?? 0) + viewBox.width / 2 - point.x * scale,
      y: (viewBox.y ?? 0) + viewBox.height / 2 - point.y * scale,
      scale
    });
    services.applyTransform();
  }

  function getEdgeCenter(edge) {
    const points = edge?.points || [];
    const middle = points[Math.floor(points.length / 2)];
    return middle || points[0] || null;
  }

  return Object.freeze({ activateSearchResult, revealSearchTarget, addSearchResultToFocus, centerGraphPoint, getEdgeCenter });
}

export const searchNavigationPorts = Object.freeze({
  historyActions: {
    "activateSearchResult": "Locate search target",
    "addSearchResultToFocus": "Add search target to Focused"
  },
  state: [
    "currentModule", "faninDepth", "fanoutDepth", "focusedRootNodeIds", "fullGraph", "graph",
    "transform"
  ],
  elements: [
    "mount", "searchResults"
  ],
  services: [
    "applyTransform", "renderCurrentModuleGraph", "selectModule",
    "setSelectedNet", "setSelectedNode", "setSingleTransform", "setStatus", "singleViewSession"
  ]
});
