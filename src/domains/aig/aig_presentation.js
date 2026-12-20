// "abc" is the persisted identifier for Logic View.
export const DEFAULT_AIG_VIEW_STYLE = "abc";

export function normalizeAigViewStyle(style) {
  return style === "standard" ? style : DEFAULT_AIG_VIEW_STYLE;
}

function connectionHighlight(policy) {
  const value = policy?.connectionHighlight ?? (policy?.neighbors === false ? "off" : "all");
  if (value === "off") return "off";
  const depth = typeof value === "string" ? Number(value) : value;
  return Number.isSafeInteger(depth) && depth > 0 ? depth : "all";
}

export function normalizeAigPresentation(value = {}) {
  return Object.freeze({ critical: value?.critical === true, fanout: value?.fanout === true,
    viewStyle: normalizeAigViewStyle(value?.viewStyle), connectionHighlight: connectionHighlight(value),
    structureLabels: value?.structureLabels !== false, structureDim: value?.structureDim !== false,
    fanoutThreshold: Math.max(1, Math.min(1000000, Math.trunc(Number(value?.fanoutThreshold) || 2))) });
}

export function aigNodeStyle(node, analysis, index, policy) {
  if (node.kind === "boundary") {
    return {
      fill: "#f1f5f9",
      "fill-opacity": 0.55,
      stroke: "#94a3b8",
      "stroke-width": 1.25,
      "stroke-dasharray": "4 3"
    };
  }
  const critical = policy.critical && index.criticalNodes.has(node.id);
  const highFanout = policy.fanout && (analysis.fanout[node.id] || 0) >= policy.fanoutThreshold;
  return { fill: critical ? "#fee2e2" : node.kind === "pi" ? "#e0f2fe" : node.kind === "po" ? "#ecfdf5" : "#ffffff",
    stroke: highFanout ? "#ea580c" : "#334155",
    "stroke-width": highFanout ? 3 : critical ? 2 : 1.5 };
}

const fanoutBuckets = new WeakMap();

// Only real nodes that cross the threshold change stroke. The source
// fanout counts remain authoritative even on a clipped display.
export function* changedFanoutNodes(model, analysis, before, after) {
  const prior = before.fanout ? before.fanoutThreshold : Infinity;
  const next = after.fanout ? after.fanoutThreshold : Infinity;
  if (prior === next) return;
  let buckets = fanoutBuckets.get(model);
  if (!buckets) {
    buckets = new Map();
    for (const node of model.nodes) {
      const count = analysis.fanout[node.id];
      if (!count || node.kind === "boundary") continue;
      if (!buckets.has(count)) buckets.set(count, []);
      buckets.get(count).push(node.id);
    }
    fanoutBuckets.set(model, buckets);
  }
  for (const [count, ids] of buckets) if ((count >= prior) !== (count >= next)) yield* ids;
}

export function aigEdgeStyle(edge, index, policy) {
  const critical = policy.critical && index.criticalEdges.has(edge.id);
  return { stroke: critical ? "#dc2626" : "#64748b", "stroke-width": critical ? 2.8 : 1.5,
    "stroke-dasharray": edge.inverted ? "5 4" : null, "data-aig-critical": critical ? "" : null };
}
