import { collectionRecordBudget } from "../../netlist/connection_record_budget.js";
import { createSignalIntervalIndex, readSignalInterval, SIGNAL_INTERVAL_POLICY } from "../../netlist/signal_interval_index.js";

const indexes = new WeakMap();
const empty = { matches: [], diagnostics: [], partial: false };

// Keep display evidence local to this graph. Replacing a projection, its
// aliases or declaration facts invalidates both the name and range indexes.
export function signalEdgeLookup(graph) {
  const { edges = [], aliases, signalConnections: facts } = graph;
  const identity = [edges, edges.length, aliases, aliases?.length, facts, facts?.signalIds, facts?.signalRanges,
    facts?.drivers, facts?.drivers?.length, facts?.loads, facts?.loads?.length, facts?.conflicts, facts?.conflicts?.length,
    facts?.recordBudget, facts?.diagnostics, facts?.diagnostics?.length,
    graph.busProjection, graph.busProjection?.displayEdgeIds];
  const previous = indexes.get(graph);
  if (previous && identity.every((item, index) => previous.identity[index] === item)) return previous.lookup;
  const byNet = new Map(), bySignal = new Map(), byId = new Map(), order = new Map();
  const ids = new Set(Object.values(facts?.signalIds || {}));
  const conflicts = new Set((facts?.conflicts || []).map(item => item.signalId));
  const recordBudget = collectionRecordBudget(facts);
  const sources = new Set();
  function add(map, key, edge) {
    if (!key) return;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(edge);
  }
  edges.forEach((edge, index) => {
    add(byNet, edge.net, edge);
    byId.set(edge.id, edge);
    order.set(edge, index);
    for (const span of [edge.signalSpan, edge.sourceSignalSpan, edge.logicalSignalRange]) {
      if (!span?.signalId) continue;
      ids.add(span.signalId);
      add(bySignal, span.signalId, edge);
    }
  });
  for (const pair of aliases || []) {
    if (pair?.equivalent !== false && pair?.rhsRange && pair?.lhsRange) sources.add(pair.rhsRange.signalId);
  }
  let forward, bounds;
  const lookup = { byNet, bySignal, byId, ids, order,
    inferredRange(signalId) {
      // Old graphs have no declaration table. Infer only their evidenced
      // extent, once per graph, keeping a single slot distinct from a bus.
      if (!bounds) {
        bounds = new Map();
        function include(span) {
          const interval = readSignalInterval(span);
          if (!interval) return;
          const previous = bounds.get(interval.signalId);
          if (!previous) bounds.set(interval.signalId, { signalId: interval.signalId, left: interval.high, right: interval.low });
          else {
            previous.left = Math.max(previous.left, interval.high);
            previous.right = Math.min(previous.right, interval.low);
          }
        }
        for (const edge of edges) {
          include(edge.signalSpan); include(edge.sourceSignalSpan); include(edge.logicalSignalRange);
        }
        for (const list of [facts?.drivers, facts?.loads]) for (const record of list || []) include(record);
      }
      const span = bounds.get(signalId);
      return span && span.left !== span.right && Number.isSafeInteger(span.left - span.right + 1) ? { ...span } : null;
    },
    matchingEdge(match) {
      const edge = byId.get(match.recordId);
      if (!edge) return null;
      // A shared target interval alone cannot identify its driver. Require
      // the actual folded head if conflict records were lost at collection.
      const head = edge.collapsedAliasHead || edge.collapsedAliasNodeIds?.[0];
      if (!recordBudget && edge.logicalEdgeIds?.length > 1 && !conflicts.has(edge.signalSpan.signalId)) return edge;
      return head && match.aliasIds.includes(head) ? edge : null;
    },
    downstream(range) {
      if (!range || !sources.has(range.signalId)) return empty;
      forward ??= foldedLoads(edges, aliases, facts);
      const result = forward.queryLoads(range);
      if (!recordBudget) return result;
      const warning = { operation: "netlist.connections.collect", code: "interval.record-limit", severity: "warning",
        reason: "connection-record-budget", partial: true, recordBudget };
      return { ...result, partial: true,
        diagnostics: [warning, ...result.diagnostics.slice(0, SIGNAL_INTERVAL_POLICY.maximumDiagnostics - 1)],
        diagnosticsTruncated: result.diagnosticsTruncated || result.diagnostics.length >= SIGNAL_INTERVAL_POLICY.maximumDiagnostics };
    } };
  indexes.set(graph, { identity, lookup });
  return lookup;
}

// Use only directed, actually folded assignments. A search from a producer
// can reach its consumers. A search from one consumer cannot cross back to
// a sibling. Visible assigns and non-equivalent conversions stop the walk.
function foldedLoads(edges, pairs, facts) {
  const aliases = [], loads = [], targets = new Set();
  const valid = span => {
    const interval = readSignalInterval(span);
    if (!interval) return false;
    const declaration = Object.hasOwn(facts?.signalRanges || {}, span.signalId) && facts.signalRanges[span.signalId];
    return !declaration || (interval.low >= Math.min(declaration.msb, declaration.lsb) &&
      interval.high <= Math.max(declaration.msb, declaration.lsb));
  };
  for (const pair of pairs) {
    if (pair?.equivalent === false || !pair?.nodeId || !valid(pair.lhsRange) || !valid(pair.rhsRange)) continue;
    aliases.push({ id: pair.nodeId, lhs: pair.lhsRange, rhs: pair.rhsRange });
    targets.add(pair.lhsRange.signalId);
    if (aliases.length > SIGNAL_INTERVAL_POLICY.maximumRecords) break;
  }
  for (const edge of edges) {
    if (aliases.length + loads.length > SIGNAL_INTERVAL_POLICY.maximumRecords) break;
    if (!edge.id || !targets.has(edge.signalSpan?.signalId) || !valid(edge.signalSpan)) continue;
    loads.push({ ...edge.signalSpan, id: edge.id });
  }
  return createSignalIntervalIndex({ aliases, loads });
}
