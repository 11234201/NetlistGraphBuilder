import { createNavigationCommands } from "./remote_navigation_commands.js";
import { buildModuleHierarchy } from "../domains/netlist/module_hierarchy.js";
import { compareSelectionId } from "../domains/netlist/compare_objects.js";
import { createProviderSourceSnapshotQuery, findProviderSelectionNode } from "./provider_source_snapshot.js";
import { graphNodeToObjectRef } from "../domains/netlist/graph_object_refs.js";

// The application state remains owned by the existing workspace controllers.
// This adapter projects one side for the duration of a single command query.
export function createNavigationPort({ state, getElements, actions, netRouting, renderCompletion,
  domainWorkbench, search, clearSearch, readSelection, debugEditing }) {
  const readNetlistScope = side => {
    const occurrence = side ? state.compare.occurrenceContexts?.[side] : state.occurrenceContext;
    const unitId = side ? state.compare[side + "ModuleName"] : state.currentModule?.name;
    return { documentId: state.document?.documentId, sourceRevision: state.document?.sourceRevision, side, unitId,
      rootModuleName: occurrence?.rootModuleName || unitId, occurrencePath: occurrence?.occurrencePath || [] };
  };
  const sourceQuery = createProviderSourceSnapshotQuery({ readModules: () => state.design?.modules, readScope: readNetlistScope,
    readDisplayGraph: side => side ? state.compare.graphs[side] : state.graph });
  function read(side) {
    const compare = state.compare.active ? state.compare : null;
    const selectedSide = compare?.activeSide || compare?.selectedSide;
    side = compare ? side || selectedSide || "left" : null;
    const full = side ? compare.fullGraphs[side] : state.fullGraph;
    const graph = side ? compare.graphs[side] : state.graph;
    const selection = side ? readSelection(side) : null;
    const sourceSelection = selection && findProviderSelectionNode(graph, selection);
    const scope = readNetlistScope(side);
    const el = getElements();
    return {
      compare:Boolean(compare), side, selectedSide, graph, full:full || graph,
      selected:side ? sourceSelection ? selection.kind === "net" ? "net:" + sourceSelection.net : sourceSelection.id :
        compareSelectionId(selection?.kind === "cross-path" ? graph : full || graph, selection) :
        state.selectedNodeId || (state.selectedNet ? "net:" + state.selectedNet : null),
      moduleName:side ? compare[side + "ModuleName"] : state.currentModule?.name,
      documentId:state.document?.documentId, sourceRevision:state.document?.sourceRevision,
      occurrence:side ? compare.occurrenceContexts?.[side] || null : state.occurrenceContext,
      readNetlistScope: () => scope,
      acceptsSourceRef: ref => sourceQuery.accepts(ref, { documentId: scope.documentId, unitId: scope.unitId }, side),
      sourceRefForObject: object => graphNodeToObjectRef(object, scope),
      readSourceSnapshot: object => sourceQuery.snapshot(object, side),
      mode:graph?.view?.mode || state.viewMode,
      roots:side ? compare.focusedRootNodeIds[side] : state.focusedRootNodeIds,
      activeRoot:side ? compare.activeFocusedRootNodeId[side] : state.activeFocusedRootNodeId,
      fanin:state.faninDepth, fanout:state.fanoutDepth,
      transform:side ? compare.transforms[side] : state.transform,
      mount:side ? el[side + "Mount"] : el.mount,
      overrides:side ? compare.graphOverrides[side] : state.graphOverrides,
      positions:side ? compare.nodePositions[side] : state.nodePositions,
      sizes:side ? compare.nodeSizes[side] : state.nodeSizes,
      adjust:debugEditing?.isActive(state.calibrationMode) || false, aliases:state.showAliases, hubs:state.useFanoutHubs,
      symbols:state.presentationPolicy.gateSymbolMode, provider:state.layoutProviderId, spacing:state.layoutPolicy.spacing,
      historyIndex:state.viewHistory.index, historyCount:state.viewHistory.entries.length
    };
  }
  return createNavigationCommands({ read, actions, elements:getElements(), netRouting, renderCompletion, debugEditing,
    hierarchy:() => buildModuleHierarchy(state.design), domainWorkbench, search, clearSearch });
}
