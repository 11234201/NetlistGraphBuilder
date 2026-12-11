import { annotateGraphTiming } from "../../timing/timingAnnotation.js";
import { deriveTimingDataset } from "../../timing/timing_freshness.js";

// Reuse positioned geometry. Timing updates never invoke layout or modify an
// automatic graph; every returned graph is a presentation derivative.
export function projectProviderTiming(workspace, dataset, options = {}) {
  const source = workspace.fullGraph;
  const cleanSource = withoutTiming(source);
  const effective = dataset?.allowCriticalHighlight === false ? dataset : deriveTimingDataset(dataset,
    options.current, { moduleName: source.moduleName, rootModuleName: options.occurrenceRootModuleName || source.moduleName,
      occurrencePath: options.occurrencePath || [] });
  const fullGraph = annotateGraphTiming(cleanSource, effective, options);
  const byId = new Map(fullGraph.nodes.map(node => [node.id, node]));
  const project = graph => {
    if (!graph) return graph;
    const clean = withoutTiming(graph);
    return { ...clean, nodes: clean.nodes.map(node => {
      const timing = byId.get(node.id);
      return timing?.timing || timing?.timingMatchEvidence ? { ...node,
        ...(timing.timing && { timing: timing.timing }),
        ...(timing.timingMatchEvidence && { timingMatchEvidence: timing.timingMatchEvidence }) } : node;
    }), ...(fullGraph.netTiming && { netTiming: fullGraph.netTiming }),
      ...(fullGraph.timingSummary && { timingSummary: fullGraph.timingSummary }) };
  };
  return { fullGraph, autoGraph: project(workspace.autoGraph), graph: project(workspace.graph), timing: effective };
}

function withoutTiming(graph) {
  const { timingSummary, netTiming, ...base } = graph;
  return { ...base, nodes: graph.nodes.map(node => {
    if (!Object.hasOwn(node, "timing") && !Object.hasOwn(node, "timingMatchEvidence")) return node;
    const { timing, timingMatchEvidence, ...baseNode } = node;
    return baseNode;
  }) };
}
