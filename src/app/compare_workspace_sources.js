import { timingForView } from "./compare_source_scope.js";

// Narrow source projection shared by Compare computation and its diagnostics.
// It preserves side ownership even when both canonical module names are equal.
export function createCompareWorkspaceSources(readSource) {
  return Object.freeze({
    options(sides = ["left", "right"]) {
      const sources = Object.fromEntries(sides.map(side => [side, readSource(side)]));
      return {
        sideDocuments: Object.fromEntries(sides.map(side => [side, sources[side].document])),
        sideModuleLibraries: Object.fromEntries(sides.map(side => [side, sources[side].modules])),
        sideArtifactIdentities: Object.fromEntries(sides.map(side => [side, {
          documentId: sources[side].document?.documentId, sourceRevision: sources[side].document?.sourceRevision,
          sourceIdentity: sources[side].sourceIdentity }])),
        independentTiming: sides.some(side => sources[side].pinned)
      };
    },
    report({ workspace, compare, sharedTiming, logProcess, reportTiming, reportCells, requestId, provider }) {
      for (const side of ["left", "right"]) {
        const source = readSource(side);
        const timing = timingForView(source, compare.sideTiming?.[side], sharedTiming);
        reportTiming(logProcess, workspace.fullGraphs[side], timing, { document: source.document, side, requestId });
        reportCells(logProcess, workspace.fullGraphs[side], { document: source.document, side, requestId,
          provider, displayGraph: workspace.graphs[side] });
      }
    }
  });
}
