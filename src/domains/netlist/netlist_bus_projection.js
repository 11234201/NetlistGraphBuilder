import { NETLIST_BUS_PROJECTION_VERSION, MAXIMUM_PROJECTION_BITS, MAXIMUM_LABEL_BITS } from "./bus_projection_policy.js";
import { bundleBusTerminals } from "./bus_port_bundling.js";
import { expandOverlappingSourceIntervals } from "./bus_overlap_refinement.js";
import { addTerminalAdapters } from "./bus_terminal_adapters.js";

export { NETLIST_BUS_PROJECTION_VERSION, MAXIMUM_PROJECTION_BITS, MAXIMUM_LABEL_BITS } from "./bus_projection_policy.js";
export { projectPrimaryBusPorts } from "./bus_port_bundling.js";
export { projectForeignTerminalJoins } from "./bus_terminal_adapters.js";

export function projectNetlistPath(graph, path) {
  if (!path || !graph.busProjection && !graph.nodes.some(node => node.kind === "constant" && node.logicalNodeIds?.length)) return path;
  const { displayNodeIds = {}, displayEdgeIds = {} } = graph.busProjection || {};
  const edgeIds = new Set([...path.edgeIds].flatMap((id) => Object.hasOwn(displayEdgeIds, id) ? displayEdgeIds[id] : [id]));
  const nodeIds = new Set([...path.nodeIds].map((id) => Object.hasOwn(displayNodeIds, id) ? displayNodeIds[id] : id));
  for (const edge of graph.edges) {
    if (edgeIds.has(edge.id)) { nodeIds.add(edge.source); nodeIds.add(edge.target); }
  }
  return { ...path, logicalEdgeIds: path.edgeIds, logicalNodeIds: path.nodeIds, edgeIds, nodeIds };
}

export function projectNetlistBuses(graph, fullGraph = graph) {
  const bundle = bundleBusTerminals(graph);
  if (!bundle) return graph;
  const { nodes, displayNodeIds, nodesByDisplayId, mergedRuns } = bundle;
  const overlapProjection = expandOverlappingSourceIntervals(bundle.edges, mergedRuns, nodesByDisplayId, fullGraph);
  const edges = overlapProjection.edges;
  const adapters = addTerminalAdapters(nodes, edges, nodesByDisplayId, fullGraph, {
    focused: graph.view?.mode === "focused", unroutedNets: graph.unroutedNets, remainingSplitBits: overlapProjection.remainingBits
  });
  const projectionDiagnostics = [...overlapProjection.diagnostics, ...adapters.diagnostics];
  const displayEdgeIds = new Map();
  for (const edge of edges) {
    for (const id of edge.logicalEdgeIds || [edge.id]) {
      const ids = displayEdgeIds.get(id);
      if (ids) ids.push(edge.id);
      else displayEdgeIds.set(id, [edge.id]);
    }
  }
  return {
    ...graph, nodes, edges,
    ...(projectionDiagnostics.length ? { diagnostics: [...(graph.diagnostics || []), ...projectionDiagnostics] } : {}),
    busProjection: {
      version: NETLIST_BUS_PROJECTION_VERSION,
      detailBudget: { maximumBits: MAXIMUM_PROJECTION_BITS, overlapBits: MAXIMUM_PROJECTION_BITS - overlapProjection.remainingBits,
        splitBits: overlapProjection.remainingBits - adapters.remainingSplitBits, remainingBits: adapters.remainingSplitBits,
        maximumLabelBits: MAXIMUM_LABEL_BITS, skippedLabelChecks: adapters.skippedLabelChecks },
      displayNodeIds: Object.fromEntries(displayNodeIds),
      displayEdgeIds: Object.fromEntries(displayEdgeIds)
    },
    layoutContract: "netlist-bus-projection"
  };
}
