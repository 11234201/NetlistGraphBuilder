import { getSignalConnectionQuery } from "../../netlist/signal_connection_query.js";
import { resolveUnroutedNets } from "./net_routing.js";

// Only the uncut Whole graph has all contacts. Keep its missing-driver
// evidence intact for search, Focused, timing and path analysis.
export function projectPartialOutputs(graph, options = {}) {
  if (!graph.partialOutputLoads?.length || !graph.signalConnections || graph.hiddenOutputBits ||
      graph.providerDirectory || options.preserveLegacyProjection || graph.view && graph.view.mode !== "whole") return graph;

  const query = getSignalConnectionQuery(graph);
  // Missing drivers cannot be inferred from a truncated interval index.
  if (query.recordBudget || !Array.isArray(graph.signalConnections.conflicts)) return graph;
  const excluded = resolveUnroutedNets(graph, options.unroutedNets);
  const conflicts = new Set(graph.signalConnections.conflicts.map(({ signalId }) => signalId));
  const contacts = new Map();
  for (const { members } of graph.partialOutputLoads) for (const { nodeId, sourceId } of members) {
    contacts.set(nodeId, null);
    if (sourceId) contacts.set(sourceId, null);
  }
  for (const node of graph.nodes) if (contacts.has(node.id)) contacts.set(node.id, node);

  const hidden = new Set(), coverage = new Map(), hiddenOutputBits = [];
  for (const { signalId, members } of graph.partialOutputLoads) {
    if (conflicts.has(signalId) || !members.every(({ nodeId }) => contacts.get(nodeId)?.kind === "output")) continue;
    const drivers = query.queryDrivers({ signalId, left: members[0].bitIndex, right: members.at(-1).bitIndex });
    if (!knownDrivers(drivers)) continue;
    const visible = [], driven = [], undriven = [], omitted = [];
    let segment = 0;
    for (const { nodeId, bitIndex, sourceId } of members) {
      const { right, driverCount } = drivers.segments[segment];
      if (bitIndex === right) segment++;
      (driverCount ? driven : undriven).push(bitIndex);
      const port = contacts.get(nodeId), source = contacts.get(sourceId);
      if (!driverCount && source?.kind === "implicit" && source.ref.name === port.ref.name &&
          !source.timing && !port.timing && !excluded.has(port.ref.name)) {
        omitted.push(bitIndex);
      } else visible.push(bitIndex);
    }
    if (!driven.length || !omitted.length) continue;
    hiddenOutputBits.push([signalId, omitted]);
    const outputCoverage = { declaredWidth: members.length, visible, driven, undriven };
    const skipped = new Set(omitted);
    for (const { nodeId, bitIndex, sourceId } of members) {
      if (skipped.has(bitIndex)) {
        hidden.add(sourceId);
        hidden.add(nodeId);
      } else coverage.set(nodeId, outputCoverage);
    }
  }
  if (!hidden.size) return graph;
  return {
    ...graph, hiddenOutputBits: Object.fromEntries(hiddenOutputBits),
    nodes: graph.nodes.filter(node => !hidden.has(node.id)).map(node =>
      coverage.has(node.id) ? { ...node, outputCoverage: coverage.get(node.id) } : node),
    edges: graph.edges.filter(edge => !hidden.has(edge.source) && !hidden.has(edge.target))
  };
}

function knownDrivers(result) {
  if (!result.segments.length || result.segments.some(segment => segment.driverCount > 1)) return false;
  // An explicit literal (including X/Z) has a definite source even though
  // signal queries stop at its non-traversable wiring boundary.
  return !result.partial || !result.diagnosticsTruncated && result.diagnostics.every(item =>
    item.code === "signal.wiring-boundary" || item.code === "signal.range-boundary") &&
    result.matches.every(({ proof }) => proof.kind === "exact-slot" || proof.fill);
}
