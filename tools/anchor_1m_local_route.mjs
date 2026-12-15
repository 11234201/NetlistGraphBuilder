import { createHash } from "node:crypto";
import { geometryCounters } from "./anchor_1m_route_geometry.mjs";

const kinds = ["direct", "channel", "local-detour", "outer-lane"];
const reasons = ["diagonal", "node", "access", "side", "entry", "reserved"];
const indexes = ["node", "validation", "score"];
const metrics = ["generated", "generatedMs", "testedMs", "zero", "usable", "rejected",
  "laneNodeQueries", "laneNodeHits", "laneReservedQueries", "laneReservedHits", "laneForeign",
  ...["exact", "vertical", "horizontal", "other"].flatMap(label =>
    [label + "Scores", label + "Hits", label + "Ms"]),
  ...indexes.flatMap(key => [key + "Sampled", key + "Repeated"]), ...geometryCounters];
const newMetrics = () => ({ ...Object.fromEntries(metrics.map(key => [key, 0])), reasons: {} });

function accumulate(target, source) {
  for (const key of metrics) target[key] += source[key];
  for (const [key, value] of Object.entries(source.reasons)) target.reasons[key] = (target.reasons[key] ?? 0) + value;
}

function bucket(edge, kind) {
  if (!kinds.includes(kind)) throw new Error("Unknown local route kind");
  return edge.byKind[kind] ??= newMetrics();
}

// Retain the last 16 samples. Check every score query, and at most
// the first 512 node and overlap queries for each edge.
// Never read a coordinate accessor just to collect diagnostic evidence.
function coordinates(start, end) {
  const values = [];
  for (const point of [start, end]) for (const key of ["x", "y"]) {
    const value = Object.getOwnPropertyDescriptor(point, key)?.value;
    if (!Number.isFinite(value)) return null;
    values.push(value);
  }
  return values;
}

function recordEdge(totals, edge, result) {
  const counts = newMetrics();
  for (const row of Object.values(edge.byKind)) {
    if (row.generated !== row.usable + row.rejected || row.generated !== row.validations ||
        row.usable > row.scores || row.zero > row.usable ||
        metrics.some(k => !Number.isFinite(row[k]) || row[k] < 0)) {
      throw new Error("Incomplete local candidate measurement");
    }
    accumulate(counts, row);
  }
  const routed = result.status === "routed";
  if (counts.zero > 1 || (counts.zero && edge.firstZero !== counts.generated) ||
      routed !== Boolean(counts.usable) || (!routed && result.diagnostics?.[0]?.candidateCount !== counts.generated)) {
    throw new Error("Incomplete local route measurement");
  }
  for (const [kind, row] of Object.entries(edge.byKind)) accumulate(bucket(totals, kind), row);
  accumulate(totals.counts, counts);
  totals.calls++;
  totals.ms += edge.ms;
  if (!routed) totals.unroutable++;
  if (edge.firstZero) totals.firstZeroSum += edge.firstZero;
  totals.maxGenerated = Math.max(totals.maxGenerated, counts.generated);
  // Only short, fixed-size summaries of the most expensive calls survive.
  const slow = totals.slow;
  if (slow.length < 6 || edge.ms > slow.at(-1).ms) {
    slow.push({ index: totals.calls - 1, ms: edge.ms, kind: result.kind, firstZero: edge.firstZero, counts });
    slow.sort((a, b) => b.ms - a.ms || a.index - b.index);
    if (slow.length > 6) slow.pop();
  }
}

export function localRouteProbe() {
  let edge, recent, choices;
  const local = {
    current: null,
    reset() { edge = recent = choices = null; local.current = null; },
    scoring(kind) {
      // The compatibility comparator rescores the incumbent. Credit its
      // own kind, then restore the challenger for the remaining checks.
      return local.current = bucket(edge, kind);
    },
    segment(name, start, end) {
      const row = local.current;
      if (!row) return;
      const sample = recent[name];
      if (name !== "score" && sample.count >= 512) return;
      const values = coordinates(start, end);
      if (!values) return "other";
      row[name + "Sampled"]++;
      const exact = sample.items.some(previous => previous.every((v, i) => Object.is(v, values[i])));
      if (exact) row[name + "Repeated"]++;
      let label = exact ? "exact" : "other";
      if (name === "score" && !exact) {
        const [x, y, u, v] = values;
        if (x === u && sample.items.some(p => p[0] === x && p[2] === u && (p[1] === y || p[3] === v))) label = "vertical";
        else if (y === v && sample.items.some(p => p[1] === y && p[3] === v && (p[0] === x || p[2] === u))) label = "horizontal";
      }
      sample.items[sample.count++ % 16] = values;
      return label;
    },
    lanes(nodes, selected) {
      if (!edge) return;
      const row = bucket(edge, "local-detour");
      row.laneNodeQueries++;
      row.laneNodeHits += nodes.length;
      row.laneForeign += selected.length;
    },
    reserved(count) {
      if (!edge) return;
      const row = bucket(edge, "local-detour");
      row.laneReservedQueries++;
      row.laneReservedHits += count;
    },
    *iterate(candidates) {
      if (!edge) return yield* candidates;
      let start = performance.now();
      for (const candidate of candidates) {
        const ready = performance.now();
        const row = local.current = bucket(edge, candidate.kind);
        row.generatedMs += ready - start;
        row.generated++;
        row.reject = null;
        try { yield candidate; }
        finally {
          start = performance.now();
          row.testedMs += start - ready;
          local.current = null;
        }
      }
    },
    tested(usable) {
      const row = local.current;
      if (!row) return;
      if (usable) row.usable++;
      else {
        if (!reasons.includes(row.reject)) throw new Error("Missing local route rejection reason");
        row.rejected++;
        row.reasons[row.reject] = (row.reasons[row.reject] ?? 0) + 1;
      }
    },
    zero(index) {
      if (!local.current) return;
      local.current.zero++;
      edge.firstZero = index;
    },
    route(counters, edgeId, run) {
      const aggregate = counters.local ??= { byKind: {}, counts: newMetrics(), slow: [], calls: 0, ms: 0,
        maxGenerated: 0, unroutable: 0, firstZeroSum: 0 };
      choices ??= createHash("sha256");
      counters.routeCalls++;
      edge = { firstZero: null, byKind: {} };
      recent = Object.fromEntries(indexes.map(key => [key, { items: [], count: 0 }]));
      const start = performance.now();
      try {
        const result = run();
        edge.ms = performance.now() - start;
        const choice = JSON.stringify([edgeId, result.status, result.kind, result.points, result.diagnostics]) + "\n";
        recordEdge(aggregate, edge, result);
        choices.update(choice);
        aggregate.choiceSha = choices.copy().digest("hex");
        return result;
      } finally {
        edge = recent = local.current = null;
      }
    }
  };
  return local;
}

export function newJoinCounts() {
  return { calls: 0, candidates: 0, selected: 0, incidentRejected: 0, invalidated: 0, positioned: 0,
    budgetRejected: 0, declinedEdges: 0, missingEndpoints: 0, routeCalls: 0, adopted: 0,
    reusedEdges: 0, qualityRejected: 0, retainedBatch: 0, discardedCalls: 0, fallback: 0, unchanged: 0 };
}

// Summing per kind and summing per edge group floating-point terms differently.
function sameMs(a, b) {
  return Number.isFinite(a) && Number.isFinite(b) && a >= 0 && b >= 0 &&
    Math.abs(a - b) <= 1e-9 * Math.max(1, a, b);
}

export function checkJoin(row) {
  if (Object.keys(newJoinCounts()).some(key => !Number.isSafeInteger(row[key]) || row[key] < 0) ||
      row.selected + row.incidentRejected > row.candidates || row.fallback + row.adopted > row.calls ||
      Boolean(row.selected) !== Boolean(row.fallback + row.adopted) ||
      row.budgetRejected > row.positioned || row.discardedCalls > row.routeCalls ||
      row.invalidated !== row.declinedEdges + row.missingEndpoints + row.routeCalls + row.reusedEdges ||
      row.routeCalls !== (row.local?.calls ?? 0)) throw new Error("Incomplete Join routing measurement");
  if (!row.routeCalls) return;
  const { choiceSha, byKind, counts, slow, calls, ms, unroutable, maxGenerated } = row.local;
  const expected = newMetrics();
  for (const [kind, bucket] of Object.entries(byKind)) {
    if (!kinds.includes(kind) || metrics.some(k => !Number.isFinite(bucket[k]) || bucket[k] < 0) ||
        bucket.rejected !== Object.values(bucket.reasons).reduce((a, b) => a + b, 0) ||
        bucket.generated !== bucket.validations || bucket.generated !== bucket.rejected + bucket.usable ||
        bucket.scores < bucket.usable ||
        !sameMs(bucket.scoreQueryMs, bucket.exactMs + bucket.verticalMs + bucket.horizontalMs + bucket.otherMs) ||
        bucket.scoreQueries !== bucket.exactScores + bucket.verticalScores + bucket.horizontalScores + bucket.otherScores ||
        bucket.scoreHits !== bucket.exactHits + bucket.verticalHits + bucket.horizontalHits + bucket.otherHits) {
      throw new Error("Incomplete local candidate counts");
    }
    accumulate(expected, bucket);
  }
  if (!/^[\da-f]{64}$/.test(choiceSha) || !Number.isFinite(row.routeMs) || row.routeMs < 0 ||
      !Number.isFinite(ms) || ms < 0 || !Number.isSafeInteger(unroutable) || unroutable < 0 || unroutable > calls ||
      !Number.isSafeInteger(maxGenerated) || maxGenerated < 0 || maxGenerated > counts.generated ||
      !Array.isArray(slow) || slow.length !== Math.min(6, calls) ||
      slow.some(item => !Number.isSafeInteger(item.index) || item.index < 0 || item.index >= calls ||
        !Number.isFinite(item.ms) || item.ms < 0 || item.ms > ms || item.counts.generated > maxGenerated ||
        (item.firstZero !== null && (!Number.isSafeInteger(item.firstZero) ||
          item.firstZero < 1 || item.firstZero !== item.counts.generated))) ||
      metrics.some(key => key.endsWith("Ms") ? !sameMs(counts[key], expected[key]) :
        !Number.isSafeInteger(counts[key]) || counts[key] < 0 || counts[key] !== expected[key]) ||
      reasons.some(key => counts.reasons[key] !== expected.reasons[key])) {
    throw new Error("Incomplete local route counts");
  }
}

export function instrumentLocalRoute(file, { before, after, replace }) {
  if (file === "localOrthogonalRouter.js") {
    replace("of iterateLocalRouteCandidates(routeContext)", "of __details.local.iterate(iterateLocalRouteCandidates(routeContext))");
    before("if (!usable) continue;", "__details.local.tested(usable);");
    after("if (score.crossings === 0) {", "__details.local.zero(candidateCount);");
  } else if (file === "localRouteCandidates.js") {
    before("const laneYs = collectLocalLaneYs(", "__details.local.lanes(relevantNodes, relevantSegments);");
  } else {
    before("return candidates.filter((segment) =>", "__details.local.reserved(candidates.length);");
  }
}
