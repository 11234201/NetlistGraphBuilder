import { normalizeFocusedRootNodeIds as normalizeFocusedSelectionRoots } from "./focusedSelection.js";
import { findCompareNode } from "../domains/netlist/compare_objects.js";
import { findGraphSyntheticBusTrunk } from "../domains/netlist/graph_object_refs.js";

export function selectedCompareRootCell(graph, compare) {
  return ["cell", "expression"].includes(compare.selectedKind) ? findCompareNode(graph, compare.selectedKind, compare.selectedName) : null;
}

export function selectedFocusedRootNet(graph, name) {
  return name && !findGraphSyntheticBusTrunk(graph, name) ? name : null;
}

export function canZoomNetlistSelection({ compare, fullGraph, graph, selectedNet, selectedNodeId }) {
  if (compare.active) {
    return Boolean(compare.selectedName) && ["cell", "expression", "net", "port", "cross-path"].includes(compare.selectedKind);
  }
  if (selectedNet) return true;
  if (graph?.view?.mode === "cross-hierarchy-path") {
    return graph.nodes.some(node => node.id === selectedNodeId && node.objectRef);
  }
  return Boolean(fullGraph?.nodes.some(node => node.id === selectedNodeId && node.kind === "cell"));
}

export function resolveFocusedRootContext(state, requestedSide) {
  if (state.compare.active) {
    const side = requestedSide || state.compare.selectedSide || "left";
    return {
      compare: true,
      side,
      fullGraph: state.compare.fullGraphs?.[side] || state.compare.graphs?.[side],
      graph: state.compare.graphs?.[side],
      roots: normalizeFocusedSelectionRoots(state.compare.focusedRootNodeIds?.[side]),
      activeRootNodeId: state.compare.activeFocusedRootNodeId?.[side] || null
    };
  }
  return {
    compare: false,
    side: null,
    fullGraph: state.fullGraph,
    graph: state.graph,
    roots: normalizeFocusedSelectionRoots(state.focusedRootNodeIds),
    activeRootNodeId: state.activeFocusedRootNodeId
  };
}
