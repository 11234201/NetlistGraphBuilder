import { createSignalIntervalIndex, readSignalInterval, SIGNAL_INTERVAL_POLICY } from "../netlist/signal_interval_index.js";

const cached = new WeakMap();
const validId = id => typeof id === "string" && id.length > 0;
const own = (table, key) => table && Object.hasOwn(table, key) ? table[key] : undefined;

function inDeclaration(graph, range) {
  const { signalId, low, high } = range;
  const declaration = own(graph.attributeDeclarations, signalId);
  const bounds = own(graph.signalConnections?.signalRanges, signalId);
  const left = declaration?.left ?? bounds?.msb, right = declaration?.right ?? bounds?.lsb;
  return left === undefined && right === undefined ||
    (low >= Math.min(left, right) && high <= Math.max(left, right));
}

function diagnostic(code, reason, range, recordId) {
  return { code, reason, operation: "netlist.inspector.attributes", severity: "warning", partial: true,
    ...(range && { signalId: range.signalId, left: range.left, right: range.right }),
    ...(recordId && { recordId }) };
}

// Keep the interval index strict. Rejected pairs have no traversable link.
// Each known end gets a diagnostic marker, found only when that end overlaps
// the query. Missing coordinates affect the whole signal, missing identities
// affect every query (as does a global record limit).
function build(graph, resolveLegacy) {
  const all = [], bySignal = new Map(), drivers = [], legacyRoots = new Set();
  const policy = SIGNAL_INTERVAL_POLICY;
  const overflow = () => ({ bySignal, all: [diagnostic("interval.record-limit", "Folded attribute index budget exceeded")] });
  if (graph.aliases.length > policy.maximumRecords) return overflow();
  let constants;
  for (const pair of graph.aliases) {
    if (pair?.equivalent === false) continue;
    const { lhs, rhs, nodeId } = pair || {};
    const legacy = pair && typeof pair === "object" && !("lhsRange" in pair || "rhsRange" in pair);
    if (legacy) {
      constants ??= new Set((graph.nodes || []).filter(node => node.kind === "constant").map(node => node.ref?.name));
      if ((validId(lhs) && constants.has(lhs)) || (validId(rhs) && constants.has(rhs))) continue;
    }
    const id = nodeId ?? (legacy && validId(lhs) && validId(rhs) ? JSON.stringify([lhs, rhs]) : undefined);
    const left = legacy && validId(lhs) ? resolveLegacy(lhs) : pair?.lhsRange;
    const right = legacy && validId(rhs) ? resolveLegacy(rhs) : pair?.rhsRange;
    const a = readSignalInterval(left), b = readSignalInterval(right);
    if (validId(id) && a && b && a.width === b.width && inDeclaration(graph, a) && inDeclaration(graph, b)) {
      drivers.push({ ...a, id, source: b }, { ...b, id, source: a });
      if (legacy && !graph.signalConnections && !graph.attributeDeclarations && a.signalId === lhs && b.signalId === rhs) {
        legacyRoots.add(lhs);
        legacyRoots.add(rhs);
      }
    } else {
      reject(a, left, lhs, nodeId);
      reject(b, right, rhs, nodeId);
    }
    if (drivers.length > policy.maximumRecords) return overflow();
  }
  return { index: createSignalIntervalIndex({ drivers }), bySignal, all, legacyRoots };

  function reject(range, raw, name, id) {
    const issue = diagnostic("interval.record-invalid", "Folded alias needs an ID and equal-width ranges within declarations",
      range, validId(id) && id);
    if (range) {
      drivers.push({ ...range, id: JSON.stringify(["invalid", issue.recordId]), endpoint: issue });
      return;
    }
    const signalId = validId(raw?.signalId) ? raw.signalId : validId(name) ? resolveLegacy(name).signalId : null;
    if (signalId) bySignal.set(signalId, { ...issue, signalId });
    else if (!all.length) all.push(issue);
  }
}

function indexFor(graph, resolveLegacy) {
  const facts = graph.signalConnections;
  const identity = [graph.aliases, graph.aliases.length, graph.nodes, graph.nodes?.length, facts,
    facts?.signalIds, facts?.signalRanges, graph.netAttributes, graph.attributeDeclarations];
  const previous = cached.get(graph);
  if (previous && identity.every((entry, i) => entry === previous.identity[i])) return previous.result;
  const result = build(graph, resolveLegacy);
  cached.set(graph, { identity, result });
  return result;
}

// Walk only the positions proven equivalent in the *folded* graph. Source
// signalConnections also describes visible assignments and directed wiring.
export function foldedAttributeCoverage(graph, selected, resolveLegacy, wholeLegacySelection) {
  const { index, bySignal, all, legacyRoots } = indexFor(graph, resolveLegacy);
  const diagnostics = [...all], pending = [], seen = new Set(), coverage = new Map();
  const reported = new Set();
  let diagnosticsTruncated = false;
  const policy = SIGNAL_INTERVAL_POLICY;
  function report(issue) {
    const key = JSON.stringify([issue.code, issue.recordId, issue.signalId, issue.left, issue.right]);
    if (reported.has(key)) return;
    if (diagnostics.length >= policy.maximumDiagnostics) { diagnosticsTruncated = true; return; }
    reported.add(key);
    diagnostics.push(issue);
  }
  function add(range, depth) {
    const { signalId, left, right } = range;
    const key = JSON.stringify([signalId, Math.min(left, right), Math.max(left, right)]);
    if (seen.has(key)) return;
    seen.add(key);
    if (depth > policy.maximumAliasDepth) {
      report(diagnostic("interval.alias-depth-limit", "Folded attribute chain depth exceeded", range));
      return;
    }
    pending.push({ range, depth });
    if (!coverage.has(signalId)) {
      coverage.set(signalId, []);
      if (bySignal.has(signalId)) report(bySignal.get(signalId));
    }
    coverage.get(signalId).push(range);
  }
  add(selected, 0);
  let remaining = policy.maximumQuerySteps;
  for (let i = 0; index && i < pending.length; i++) {
    const { range, depth } = pending[i];
    if (!remaining) {
      report(diagnostic("interval.query-budget", "Folded attribute query budget exceeded", range));
      break;
    }
    const result = index.queryDirect(range, { maximumQuerySteps: remaining });
    remaining -= result.stats.steps;
    diagnosticsTruncated ||= result.diagnosticsTruncated;
    for (const issue of result.diagnostics) report(issue);
    for (const match of result.matches) {
      if (match.endpoint?.partial) report(match.endpoint);
      else add(match.source, depth + 1);
    }
  }
  // Old snapshots with only whole-name pairs have no positional facts.
  // Do not mistake a placeholder scalar interval for a proven bit 0.
  if (wholeLegacySelection && legacyRoots?.has(selected.signalId)) {
    for (const id of coverage.keys()) if (legacyRoots.has(id)) coverage.set(id, []);
  }
  return { coverage, diagnostics, diagnosticsTruncated };
}
