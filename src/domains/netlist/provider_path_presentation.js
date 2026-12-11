// Provider membership is already validated. Add the same occurrence metadata
// consumed by the shared SVG/Canvas hierarchy overlay, without querying paths
// again or changing graph IDs, topology, source references or routing.
export function projectProviderPathPresentation(graph, { rootModuleName, occurrencePath = [] }) {
  if (typeof rootModuleName !== "string" || !rootModuleName || !Array.isArray(occurrencePath))
    throw new TypeError("Provider path presentation requires a canonical hierarchy scope");
  return { ...graph, hierarchyRootModuleName: rootModuleName,
    view: { ...graph.view, mode: "cross-hierarchy-path" },
    nodes: graph.nodes.map(node => {
      const source = node.providerObjectRef || node.ref?.providerObjectRef;
      const path = [...(source?.occurrencePath || occurrencePath)];
      return { ...node, hierarchyPath: path,
        ...(source && { label: source.displayName, subtitle: path.join("/") || source.moduleName }) };
    }) };
}
