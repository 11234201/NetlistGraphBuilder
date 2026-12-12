import { normalizeFocusedRootNodeIds as normalizeFocusedSelectionRoots } from "./focusedSelection.js";
import { findCompareNode } from "../domains/netlist/compare_objects.js";
import { findGraphSyntheticBusTrunk } from "../domains/netlist/graph_object_refs.js";

export function selectedCompareRootCell(graph, compare) {
  return ["cell", "expression"].includes(compare.selectedKind) ? findCompareNode(graph, compare.selectedKind, compare.selectedName) : null;
}

export function selectedFocusedRootNet(graph, name) {
  return name && !findGraphSyntheticBusTrunk(graph, name) ? name : null;
}

// A projected wiring node has geometry but no entry in the source graph.
// Its zoom capability expires together with the projection.
export function isBusAdapter(node) {
  return node?.kind === "wiring" && Boolean(node.busAdapter);
}

export function canZoomCompareSelection(compare) {
  if (!compare.selectedName) return false;
  if (compare.selectedKind === "wiring") {
    const graph = compare.graphs?.[compare.selectedSide || "left"];
    return isBusAdapter(findCompareNode(graph, "wiring", compare.selectedName));
  }
  return ["cell", "expression", "net", "port", "cross-path"].includes(compare.selectedKind);
}

export function canZoomNetlistSelection({ compare, fullGraph, graph, selectedNet, selectedNodeId }) {
  if (compare.active) return canZoomCompareSelection(compare);
  if (selectedNet) return true;
  if (!selectedNodeId) return false;
  if (graph?.view?.mode === "cross-hierarchy-path") {
    return graph.nodes.some(node => node.id === selectedNodeId && node.objectRef);
  }
  return Boolean(fullGraph?.nodes.some(node => node.id === selectedNodeId && node.kind === "cell") ||
    graph?.nodes.some(node => node.id === selectedNodeId && isBusAdapter(node)));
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
