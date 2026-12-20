import { SEARCH_FIRST_NODE_THRESHOLD } from "../domains/netlist/netlist_graph_projection.js";
import { netlistExportHint } from "./netlist_export_policy.js";

export function readWorkbenchViewportData({ side, compareActive, documentId, documentRevision, unitId }, readSession) {
  const context = { side, view: side ? "compare" : "single", documentId, documentRevision,
    sessionId: side ? `compare:${side}` : "single:primary", unitId };
  const isDisplayed = Boolean(side) === compareActive;
  // Retained hidden mounts can outlive their document/module. Their observers
  // and late Canvas callbacks must not create or replace canonical sessions.
  if (!isDisplayed) return { isDisplayed, context };
  const session = readSession();
  return { transform: session.viewport, viewportFrame: session.viewportFrame, isDisplayed, context };
}

export function readWorkbenchViewContext(state, elements, domainWorkbench) {
  return {
    readTraversal: () => state.compare.active
      ? { graph: state.compare.graphs[state.compare.selectedSide], kind: state.compare.selectedKind }
      : { graph: state.graph, kind: state.selectedNodeId?.startsWith("hub:") ? "hub" : null },
    readViews: () => domainWorkbench.viewport.read() || [
      { id: "single", mount: elements.mount, viewport: state.transform },
      { id: "left", mount: elements.leftMount, viewport: state.compare.transforms.left },
      { id: "right", mount: elements.rightMount, viewport: state.compare.transforms.right }
    ],
    readContext: () => ({
      documentId: state.document?.documentId, documentRevision: state.document?.sourceRevision,
      compareActive: state.compare.active, selectedSide: state.compare.selectedSide, activeSide: state.compare.activeSide,
      wholeNodeThreshold: SEARCH_FIRST_NODE_THRESHOLD,
      wholeNodeCount: state.compare.active
        ? (state.compare.fullGraphs?.left?.nodes?.length || 0) + (state.compare.fullGraphs?.right?.nodes?.length || 0)
        : state.fullGraph?.nodes?.length ?? state.currentModule?.cells?.length ?? 0,
      moduleLabel: elements.moduleHierarchyCurrent.textContent || state.currentModule?.displayName || "Workspace",
      sourceLabel: (!state.compare.active && state.currentModule?.sourceFile) || state.currentSourceLabel || "No design",
      viewMode: state.graph?.view?.mode || state.viewMode,
      svgExportHint: netlistExportHint(state.graph, "svg"),
      leftModuleName: state.compare.leftModuleName, rightModuleName: state.compare.rightModuleName,
      pathEnabled: Boolean(state.graph?.path), leftPath: Boolean(state.compare.graphs.left?.path), rightPath: Boolean(state.compare.graphs.right?.path),
      leftMode: state.compare.graphs.left?.view?.mode, rightMode: state.compare.graphs.right?.view?.mode,
      ...domainWorkbench.context()
    }),
  };
}
