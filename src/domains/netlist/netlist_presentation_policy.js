export const GATE_SYMBOL_MODES = Object.freeze(["rectangle", "conventional"]);
export const NETLIST_CONNECTION_MODES = Object.freeze(["bus", "bits"]);
export const DEFAULT_NETLIST_PRESENTATION_POLICY = Object.freeze({
  gateSymbolMode: "conventional",
  connectionMode: "bus"
});

export function normalizeNetlistPresentationPolicy(value) {
  const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  return Object.freeze({
    gateSymbolMode: GATE_SYMBOL_MODES.includes(source.gateSymbolMode)
      ? source.gateSymbolMode
      : DEFAULT_NETLIST_PRESENTATION_POLICY.gateSymbolMode,
    connectionMode: NETLIST_CONNECTION_MODES.includes(source.connectionMode)
      ? source.connectionMode
      : DEFAULT_NETLIST_PRESENTATION_POLICY.connectionMode
  });
}

export function resolveNetlistNodeTimingClass(node) {
  const timing = node.timing;
  if (!timing) return "";
  const isPort = ["input", "output", "focus-input", "focus-output"].includes(node.kind);
  const slack = isPort && !Number.isFinite(timing.worstSlack) ? timing.slack : timing.worstSlack;
  const threshold = Number.isFinite(timing.slackThreshold) ? timing.slackThreshold : 0;
  const critical = typeof timing.isCritical === "boolean" ? timing.isCritical : Number.isFinite(slack) && slack < threshold;
  return critical ? "timing-critical" : "timing-annotated";
}

export function hasHierarchyPinTargets(node) {
  return node?.kind === "cell" && Boolean(node.referencedModuleName || node.gateKind === "blackbox");
}

export function hasHierarchyImplementation(node) {
  return Boolean(node?.referencedModuleName) && node.ref?.blackbox !== true;
}

// Use the provider that produced this graph, including automatic fallback.
// Every measured forest component already has its own connected geometry.
// Older stored geometry without complete physical routes retains its display.
// Old geometry remains readable without restoring a retired layout engine.
export function resolveNetlistWireCrossingStyle(graph) {
  if (!["native-layered", "elk-layered"].includes(graph?.layoutProvider) ||
      !Array.isArray(graph.wireRoutes) || graph.wireRoutes.length === 0) return "legacy";
  const complete = graph.wireRoutes.every((route) =>
    hasCompleteTopology(route) && route.treeFallback === false &&
    typeof route.netGroupKey === "string" && route.netGroupKey.length > 0 &&
    typeof route.id === "string" && route.id.length > 0 &&
    Array.isArray(route.logicalEdgeIds) && route.reachableTargetCount === route.logicalEdgeIds.length &&
    Array.isArray(route.junctions) && route.junctions.every(isPoint) &&
    Array.isArray(route.segments) && route.segments.length > 0 && route.segments.every((segment) =>
      isPoint(segment.start) && isPoint(segment.end) &&
      (segment.start.x === segment.end.x || segment.start.y === segment.end.y)));
  if (!complete || !Array.isArray(graph.edges)) return "legacy";
  if (new Set(graph.wireRoutes.map((route) => route.netGroupKey)).size !== graph.wireRoutes.length ||
      new Set(graph.wireRoutes.map((route) => route.id)).size !== graph.wireRoutes.length) return "legacy";
  const routedIds = new Set(graph.wireRoutes.flatMap((route) => route.logicalEdgeIds.map(String)));
  return graph.edges.every((edge) => routedIds.has(String(edge.id))) ? "junctions" : "legacy";
}

function hasCompleteTopology(route) {
  return route.topology === "tree" || (
    route.topology === "forest" && route.segmentHitMembership === true &&
    Number.isInteger(route.componentCount) && route.componentCount > 1 && route.cycleCount === 0
  );
}

function isPoint(point) {
  return Number.isFinite(point?.x) && Number.isFinite(point?.y);
}
