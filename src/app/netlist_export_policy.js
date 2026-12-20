// Empty path reports still carry a query and result. Search-first stores its
// index view in Golden without pretending there is a drawing to export.
export function netlistExportHint(graph, format) {
  if (!graph || graph.path) return null;
  if (graph.view?.mode === "search-first") {
    return format === "svg" ? "Search-first has no drawing. Open a Focused or Whole view before exporting SVG." : null;
  }
  // A wire-only scene is drawable. Golden still requires positionable nodes.
  if (format === "svg" && graph.edges?.length) return null;
  return graph.nodes?.length === 0 ? "This view has no nodes. Choose a module with cells or ports to export SVG or save Golden." : null;
}
