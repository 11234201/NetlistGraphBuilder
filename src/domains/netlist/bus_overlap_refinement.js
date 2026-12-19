import { MAXIMUM_PROJECTION_BITS, terminalKey, terminalWidths, compare } from "./bus_projection_policy.js";
import { connectionKey } from "../../netlist/connection_key.js";

export function expandOverlappingSourceIntervals(edges, mergedRuns, nodesByDisplayId, fullGraph) {
  const widths = terminalWidths(nodesByDisplayId);
  const terminalWidth = edge => widths.get(edge.source)?.get(edge.sourcePin) || nodesByDisplayId.get(edge.source)?.busWidth || 1;
  // Keep the tail of each terminal's circular list. The next slot at
  // the tail is its first edge. Only carrier candidates need an array.
  const terminalEdges = new Map(), next = new Uint32Array(edges.length);
  for (let index = 0; index < edges.length; index++) {
    const edge = edges[index];
    const key = connectionKey(edge.source, edge.sourcePin);
    const tail = terminalEdges.get(key);
    next[index] = tail === undefined ? index : next[tail];
    if (tail !== undefined) next[tail] = index;
    terminalEdges.set(key, index);
  }
  const directCarrierEdges = new Set();
  for (const tail of terminalEdges.values()) {
    const node = nodesByDisplayId.get(edges[tail].source);
    const { range, parentName, name } = node?.ref || {};
    if (node?.kind !== "input" || range?.width !== terminalWidth(edges[next[tail]]) ||
        !Number.isSafeInteger(range.msb) || !Number.isSafeInteger(range.lsb) ||
        !Object.hasOwn(fullGraph.signalConnections?.signalIds || {}, parentName || name)) continue;
    const list = [];
    for (let i = next[tail]; ; i = next[i]) {
      list.push(edges[i]);
      if (i === tail) break;
    }
    const validPosition = edge => Number.isSafeInteger(edge.sourceSequencePosition) && edge.sourceSequencePosition >= 0 &&
      edge.sourceSequencePosition + (edge.busWidth || 1) <= range.width &&
      ((edge.busWidth || 1) === 1 || Math.abs(edge.sourceSequenceStep) === 1);
    if (!list.every(validPosition)) continue;
    const whole = list.filter(edge => (edge.busWidth || 1) === range.width);
    const routingNet = whole[0]?.routingNet;
    if (routingNet && whole.every(edge => edge.routingNet === routingNet)) {
      for (const edge of whole) directCarrierEdges.add(edge);
    }
  }
  const bySource = new Map();
  for (const edge of edges) {
    const width = edge.busWidth || 1, start = edge.sourceSequencePosition;
    if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(width) || width < 1 ||
        start + width > terminalWidth(edge) || directCarrierEdges.has(edge)) continue;
    const sourceKey = terminalKey(edge.source, edge.sourcePin);
    if (!bySource.has(sourceKey)) bySource.set(sourceKey, new Map());
    const intervals = bySource.get(sourceKey), key = connectionKey(start, width);
    if (!intervals.has(key)) intervals.set(key, { start, end: start + width, edges: [] });
    intervals.get(key).edges.push(edge);
  }

  const replacements = new Map();
  let remainingBits = MAXIMUM_PROJECTION_BITS, omittedOverlapClusters = 0, unresolvedOverlapClusters = 0;
  for (const [, intervals] of [...bySource].sort(([a], [b]) => compare(a, b))) {
    const ordered = [...intervals.values()].sort((a, b) => a.start - b.start || a.end - b.end);
    let cluster = [], furthest = 0;
    for (const interval of ordered) {
      if (cluster.length && interval.start >= furthest) {
        acceptCluster(cluster);
        cluster = [];
        furthest = 0;
      }
      cluster.push(interval);
      furthest = Math.max(furthest, interval.end);
    }
    acceptCluster(cluster);
  }
  const diagnostics = [];
  if (omittedOverlapClusters) diagnostics.push({ code: "vector-width-limit", operation: "netlist.bus-projection",
    severity: "warning", partial: true, reason: "bit-detail-budget",
    maximumMaterializedBits: MAXIMUM_PROJECTION_BITS, omittedOverlapClusters });
  if (unresolvedOverlapClusters) diagnostics.push({ code: "bus-overlap-unresolved", operation: "netlist.bus-projection",
    severity: "warning", partial: true, reason: "compact-source-interval", unresolvedOverlapClusters });
  const expanded = replacements.size ? edges.flatMap(edge => replacements.get(edge) || edge) : edges;
  return { edges: expanded, diagnostics, remainingBits };

  function acceptCluster(cluster) {
    if (cluster.length < 2) return;
    const wide = cluster.flatMap(interval => interval.edges).filter(edge => (edge.busWidth || 1) > 1);
    const parts = wide.map(edge => mergedRuns.get(edge));
    const valid = parts.every((run, index) => run?.length === wide[index].busWidth &&
      new Set(run.map(part => part.sourceSequencePosition)).size === wide[index].busWidth &&
      run.every(part => part.signalSpan?.width === 1 && part.source === wide[index].source &&
        part.sourcePin === wide[index].sourcePin && Number.isSafeInteger(part.sourceSequencePosition) &&
        part.sourceSequencePosition >= wide[index].sourceSequencePosition &&
        part.sourceSequencePosition < wide[index].sourceSequencePosition + wide[index].busWidth));
    if (!valid) { unresolvedOverlapClusters++; return; }
    const requestedBits = parts.reduce((total, run) => total + run.length, 0);
    if (requestedBits > remainingBits) { omittedOverlapClusters++; return; }
    remainingBits -= requestedBits;
    for (let index = 0; index < wide.length; index++) replacements.set(wide[index],
      [...parts[index]].sort((a, b) => a.sourceSequencePosition - b.sourceSequencePosition || compare(a.id, b.id)));
  }
}
