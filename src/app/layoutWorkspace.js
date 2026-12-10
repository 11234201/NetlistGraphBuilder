import { normalizeLayoutPolicy } from "../layout/layoutPolicy.js";
import { shiftWireRoutes } from "../layout/wireRoutes.js";
import { MEASURED_GRAPH_CONTRACT } from "../contracts/measured_graph.js";
import { placeNetlistBusJoins } from "../domains/netlist/netlist_bus_adapter_placement.js";
import { getGraphBounds, normalizeWorldBounds } from "../foundation/world_bounds.js";

export function layoutWorkspaceGraph(graph, options) {
  const layoutResult = layoutWorkspaceGraphAutomatically(graph, options);
  const finalize = (autoGraph) => ({
      autoGraph,
      graph: applyWorkspaceOverrides(autoGraph, {
        layoutPolicy: options.layoutPolicy,
        nodePositions: options.nodePositions,
        nodeSizes: options.nodeSizes
      })
    });
  return isPromise(layoutResult) ? layoutResult.then(finalize) : finalize(layoutResult);
}

export function layoutWorkspaceGraphAutomatically(graph, options) {
  const provider = options.layoutProvider;
  const layout = graph?.contract === MEASURED_GRAPH_CONTRACT
    ? provider.layoutMeasured.bind(provider) : provider.layout.bind(provider);
  const layoutResult = layout(graph, {
    layoutPolicy: options.layoutPolicy,
    signal: options.signal,
    jobId: options.jobId
  });
  const finalize = (providerGraph) => {
    const positioned = addWorkspaceHeadroom(providerGraph, options.layoutPolicy);
    return placeNetlistBusJoins(positioned, { initial: true, layoutPolicy: options.layoutPolicy, signal: options.signal });
  };
  return isPromise(layoutResult) ? layoutResult.then(finalize) : finalize(layoutResult);
}

export function addWorkspaceHeadroom(graph, layoutPolicy) {
  const topPadding = normalizeLayoutPolicy(layoutPolicy).spacing.topPadding;
  if (!graph || topPadding <= 0) return graph;
  const previousBounds = Object.hasOwn(graph, "bounds") ? getGraphBounds(graph) : null;
  // Keep the legacy headroom inside the extent until Scene/camera cut over
  // together. The origin stays stable and the span includes the added space.
  const bounds = previousBounds
    ? normalizeWorldBounds({ ...previousBounds, height: previousBounds.height + topPadding }) : null;
  return {
    ...graph,
    ...(bounds ? { bounds, width: bounds.width } : {}),
    nodes: graph.nodes.map((node) => ({ ...node, y: node.y + topPadding })),
    edges: graph.edges.map((edge) => ({
      ...edge,
      points: edge.points?.map((point) => ({ ...point, y: point.y + topPadding })),
      labelPoint: edge.labelPoint
        ? { ...edge.labelPoint, y: edge.labelPoint.y + topPadding }
        : edge.labelPoint
    })),
    wireRoutes: shiftWireRoutes(graph.wireRoutes, { y: topPadding }),
    height: bounds ? bounds.height : Number(graph.height || 0) + topPadding
  };
}

export function applyWorkspaceOverrides(autoGraph, options = {}) {
  return placeNetlistBusJoins(autoGraph, options);
}

function isPromise(value) {
  return Boolean(value && typeof value.then === "function");
}
