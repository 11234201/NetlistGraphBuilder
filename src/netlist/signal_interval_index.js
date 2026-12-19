import { immutableSnapshot } from "../foundation/immutable_snapshot.js";
import { connectionKey } from "./connection_key.js";

export const SIGNAL_INTERVAL_POLICY = Object.freeze({
  maximumRecords: 100000,
  maximumQuerySteps: 50000,
  maximumMatches: 10000,
  maximumSegments: 10000,
  maximumSegmentSources: 100000,
  maximumAliasDepth: 128,
  maximumAliasProofs: 1024,
  maximumDiagnostics: 64
});

export function normalizeSignalIntervalPolicy(value = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw Object.assign(new TypeError("Interval policy must be a record"), { code: "INTERVAL_POLICY_INVALID" });
  }
  const result = {};
  for (const [key, maximum] of Object.entries(SIGNAL_INTERVAL_POLICY)) {
    const requested = value[key] ?? maximum;
    if (!Number.isSafeInteger(requested) || requested < 1 || requested > maximum) {
      throw Object.assign(new TypeError(`Invalid interval policy: ${key}`), { code: "INTERVAL_POLICY_INVALID", policyField: key });
    }
    result[key] = requested;
  }
  return Object.freeze(result);
}

// Every terminal describes an inclusive net interval and a physical source ID.
// Optional source coordinates distinguish lanes/offsets of the same endpoint.
// Aliases map equal-width lhs/rhs intervals by position, never by bit expansion.
export function createSignalIntervalIndex(input = {}, options = {}) {
  const policy = normalizeSignalIntervalPolicy(options);
  const build = diagnosticCollector(policy, "netlist.intervals.build");
  const drivers = [], loads = [], aliases = [];
  const rawLists = [input?.drivers || [], input?.loads || [], input?.aliases || []];
  if (!input || typeof input !== "object" || Array.isArray(input) || rawLists.some(list => !Array.isArray(list))) {
    build.report("interval.records-invalid", "Interval records must be arrays");
  } else if (rawLists.reduce((count, list) => count + list.length, 0) > policy.maximumRecords) {
    // Reject the oversized batch as a whole; input order cannot choose which
    // records survive a limit, and no oversized copy/sort is necessary.
    build.report("interval.record-limit", "Interval record budget exceeded");
  } else {
    for (const [kind, target] of [["drivers", drivers], ["loads", loads]]) {
      for (const record of input[kind] || []) {
        const range = readRange(record), source = readRange(record?.source || record);
        if (!range || !source || !validId(record?.id) || range.width !== source.width) {
          build.report("interval.record-invalid", "A terminal needs an ID and equal-width safe ranges", record);
          continue;
        }
        target.push({ id: record.id, range, source, endpoint: immutableSnapshot(record.endpoint ?? record.id) });
      }
    }
    for (const record of input.aliases || []) {
      const lhs = readRange(record?.lhs), rhs = readRange(record?.rhs);
      if (!validId(record?.id) || !lhs || !rhs) {
        build.report("interval.alias-invalid", "An alias needs an ID and safe ranges", record);
      } else if (lhs.width !== rhs.width) {
        build.report("interval.alias-width-mismatch", "An alias must map equal-width positions", { ...record.lhs, id: record.id });
      } else aliases.push({ id: record.id, lhs, rhs });
    }
  }
  const driverTrees = buildTrees(drivers, record => record.range);
  const loadTrees = buildTrees(loads, record => record.range);
  const lhsTrees = buildTrees(aliases, record => record.lhs);
  const rhsTrees = buildTrees(aliases, record => record.rhs);
  const diagnostics = Object.freeze(build.diagnostics.map(item => Object.freeze(item)));

  function query(rangeValue, kind, followAliases, maximumSteps = policy.maximumQuerySteps) {
    if (!Number.isSafeInteger(maximumSteps) || maximumSteps < 1 || maximumSteps > policy.maximumQuerySteps) {
      throw Object.assign(new TypeError("Invalid query step budget"), { code: "INTERVAL_POLICY_INVALID", policyField: "maximumQuerySteps" });
    }
    const errors = diagnosticCollector(policy, "netlist.intervals.query", diagnostics, build.truncated);
    const stats = { steps: 0, treeVisits: 0, aliasTransitions: 0, matchedIntervals: 0, segments: 0, materializedBits: 0 };
    let exhausted = false;
    const step = () => {
      if (exhausted) return false;
      if (stats.steps >= maximumSteps) {
        exhausted = true;
        errors.report("interval.query-budget", "Interval query step budget exceeded", rangeValue);
        return false;
      }
      stats.steps++;
      return true;
    };
    const requested = readRange(rangeValue);
    if (!requested || !["drivers", "loads"].includes(kind)) {
      errors.report("interval.query-invalid", "A query needs a safe interval and a terminal kind", rangeValue);
      return queryResult([], [], errors, stats);
    }
    const terminalTrees = kind === "drivers" ? driverTrees : loadTrees;
    const aliasTrees = kind === "drivers" ? lhsTrees : rhsTrees;
    const initialKey = stateKey(requested, requested, 1);
    const pending = [{ current: requested, requested, slope: 1, depth: 0,
      history: { key: initialKey, previous: null }, aliasIds: [] }];
    const visited = new Set(), matches = [];
    for (let cursor = 0; cursor < pending.length && !exhausted; cursor++) {
      const state = pending[cursor], key = state.history.key;
      if (visited.has(key)) continue;
      visited.add(key);
      if (!step()) break;
      for (const record of findIntervals(terminalTrees.get(state.current.signalId), state.current, step, stats)) {
        const overlap = intersect(state.current, record.range);
        const queried = mapRange(state.current, state.requested, overlap);
        const source = mapRange(record.range, record.source, overlap, state.current.step);
        const slope = state.slope * record.range.step * record.source.step;
        if (matches.length >= policy.maximumMatches) {
          errors.report("interval.match-limit", "Interval match budget exceeded", state.current);
          exhausted = true; break;
        }
        matches.push({ recordId: record.id, endpoint: record.endpoint, requested: queried, source,
          slope, aliasIds: state.aliasIds });
        stats.matchedIntervals++;
      }
      if (!followAliases || exhausted) continue;
      for (const alias of findIntervals(aliasTrees.get(state.current.signalId), state.current, step, stats)) {
        const from = kind === "drivers" ? alias.lhs : alias.rhs;
        const to = kind === "drivers" ? alias.rhs : alias.lhs;
        const overlap = intersect(state.current, from);
        const nextRequested = mapRange(state.current, state.requested, overlap);
        const nextCurrent = mapRange(from, to, overlap, state.current.step);
        const slope = state.slope * from.step * to.step;
        const nextKey = stateKey(nextCurrent, nextRequested, slope);
        let cyclic = false;
        for (let history = state.history; history; history = history.previous) {
          if (!step()) break;
          if (history.key === nextKey) { cyclic = true; break; }
        }
        if (exhausted) break;
        if (cyclic) {
          errors.report("interval.alias-cycle", "Alias branch revisits the same position mapping", { ...nextCurrent, id: alias.id });
          continue;
        }
        if (state.depth >= policy.maximumAliasDepth) {
          errors.report("interval.alias-depth-limit", "Alias traversal depth budget exceeded", { ...nextCurrent, id: alias.id });
          continue;
        }
        stats.aliasTransitions++;
        pending.push({ current: nextCurrent, requested: nextRequested, slope, depth: state.depth + 1,
          history: { key: nextKey, previous: state.history }, aliasIds: [...state.aliasIds, alias.id] });
      }
    }
    const coalesced = coalesceMatches(matches, requested.step, policy, errors);
    const segments = sweepMatches(coalesced, requested, kind, policy, errors);
    stats.segments = segments.length;
    return queryResult(coalesced, segments, errors, stats);
  }

  return Object.freeze({
    policy, diagnostics, partial: build.partial, diagnosticsTruncated: build.truncated,
    stats: Object.freeze({ drivers: drivers.length, loads: loads.length, aliases: aliases.length,
      signals: new Set([...driverTrees.keys(), ...loadTrees.keys(), ...lhsTrees.keys(), ...rhsTrees.keys()]).size,
      materializedBits: 0 }),
    queryDirect: (range, { kind = "drivers", maximumQuerySteps } = {}) => query(range, kind, false, maximumQuerySteps),
    queryDrivers: (range, { maximumQuerySteps } = {}) => query(range, "drivers", true, maximumQuerySteps),
    queryLoads: (range, { maximumQuerySteps } = {}) => query(range, "loads", true, maximumQuerySteps),
    findConflicts(range) {
      const result = query(range, "drivers", true);
      return { ...result, segments: result.segments.filter(segment => segment.count > 1) };
    }
  });
}

// Reuse exactly the same physical-source deduplication and sweep when an
// on-demand sequence adapter composes several compact wiring queries.
export function summarizeSignalIntervalMatches(rangeValue, matches, options = {}) {
  const policy = normalizeSignalIntervalPolicy(options), errors = diagnosticCollector(policy, "netlist.intervals.query");
  const requested = readRange(rangeValue), parsed = [];
  const stats = { steps: 0, treeVisits: 0, aliasTransitions: 0, matchedIntervals: 0, segments: 0, materializedBits: 0 };
  if (!requested || !Array.isArray(matches) || matches.length > policy.maximumMatches) {
    errors.report("interval.match-limit", "Invalid or oversized composed interval result", rangeValue);
    return queryResult([], [], errors, stats);
  }
  for (const match of matches) {
    const positions = readRange({ signalId: requested.signalId, ...match.requested }), source = readRange(match.source);
    if (!positions || !source || positions.width !== source.width || !validId(match.recordId) ||
        positions.low < requested.low || positions.high > requested.high) {
      errors.report("interval.match-invalid", "Composed result has incompatible positions", rangeValue); continue;
    }
    parsed.push({ ...match, requested: positions, source, slope: positions.step * source.step, aliasIds: match.aliasIds || [] });
  }
  const coalesced = coalesceMatches(parsed, requested.step, policy, errors);
  const segments = sweepMatches(coalesced, requested, options.kind === "loads" ? "loads" : "drivers", policy, errors);
  stats.matchedIntervals = parsed.length; stats.segments = segments.length;
  return queryResult(coalesced, segments, errors, stats);
}

function validId(value) { return typeof value === "string" && value.length > 0; }

// Adapters validating records before insertion must use the same safe
// inclusive interval, including the overflow check on the total width.
export { readRange as readSignalInterval };

function readRange(value) {
  if (!validId(value?.signalId) || !Number.isSafeInteger(value.left) || !Number.isSafeInteger(value.right)) return null;
  const width = Math.abs(value.left - value.right) + 1;
  if (!Number.isSafeInteger(width) || width < 1) return null;
  return { signalId: value.signalId, left: value.left, right: value.right,
    low: Math.min(value.left, value.right), high: Math.max(value.left, value.right),
    step: value.left <= value.right ? 1 : -1, width };
}

function buildTrees(records, rangeFor) {
  const groups = new Map();
  for (const record of records) {
    const range = rangeFor(record);
    if (!groups.has(range.signalId)) groups.set(range.signalId, []);
    groups.get(range.signalId).push({ record, range });
  }
  function tree(values, start, end) {
    if (start >= end) return null;
    const middle = Math.floor((start + end) / 2), entry = values[middle];
    const left = tree(values, start, middle), right = tree(values, middle + 1, end);
    return { range: entry.range, record: entry.record, left, right, low: Math.min(entry.range.low, left?.low ?? Infinity, right?.low ?? Infinity),
      high: Math.max(entry.range.high, left?.high ?? -Infinity, right?.high ?? -Infinity) };
  }
  for (const [signal, group] of groups) {
    group.sort((a, b) => a.range.low - b.range.low || a.range.high - b.range.high || compareRecords(a, b));
    groups.set(signal, tree(group, 0, group.length));
  }
  return groups;
}

function* findIntervals(root, range, step, stats) {
  if (!root) return;
  const pending = [root];
  while (pending.length) {
    if (!step()) return;
    const node = pending.pop(); stats.treeVisits++;
    if (node.high < range.low || node.low > range.high) continue;
    if (node.range.low <= range.high && node.range.high >= range.low) yield node.record;
    if (node.right && node.right.high >= range.low && node.right.low <= range.high) pending.push(node.right);
    if (node.left && node.left.high >= range.low && node.left.low <= range.high) pending.push(node.left);
  }
}

function intersect(a, b) {
  const low = Math.max(a.low, b.low), high = Math.min(a.high, b.high);
  return { low, high };
}

function coordinate(from, to, value) {
  return Number(BigInt(to.left) + BigInt(to.step * from.step) * (BigInt(value) - BigInt(from.left)));
}

function mapRange(from, to, overlap, sourceStep = from.step) {
  const first = sourceStep === 1 ? overlap.low : overlap.high;
  const last = sourceStep === 1 ? overlap.high : overlap.low;
  return readRange({ signalId: to.signalId, left: coordinate(from, to, first), right: coordinate(from, to, last) });
}

function stateKey(current, requested, slope) {
  return connectionKey(current.signalId, current.left, current.right, requested.left, requested.right, slope);
}

function physicalKey(match) {
  const offset = BigInt(match.source.left) - BigInt(match.slope) * BigInt(match.requested.left);
  return JSON.stringify([match.recordId, match.source.signalId, match.slope, offset.toString()]);
}

function coalesceMatches(matches, requestedStep, policy, errors) {
  const groups = new Map();
  for (const match of matches) {
    const key = physicalKey(match);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(match);
  }
  const result = [];
  for (const [key, group] of groups) {
    group.sort((a, b) => a.requested.low - b.requested.low || a.requested.high - b.requested.high ||
      compareText(JSON.stringify(a.aliasIds), JSON.stringify(b.aliasIds)));
    let current;
    for (const next of group) {
      if (current && BigInt(next.requested.low) <= BigInt(current.requested.high) + 1n) {
        for (const id of next.aliasIds) {
          if (current.proofIds.has(id)) continue;
          if (current.proofIds.size >= policy.maximumAliasProofs) {
            errors.report("interval.alias-proof-limit", "Alias evidence budget exceeded", current.requested); break;
          }
          current.proofIds.add(id);
        }
        const low = Math.min(current.requested.low, next.requested.low), high = Math.max(current.requested.high, next.requested.high);
        const left = requestedStep === 1 ? low : high, right = requestedStep === 1 ? high : low;
        const offset = BigInt(current.source.left) - BigInt(current.slope) * BigInt(current.requested.left);
        current.requested = readRange({ signalId: current.requested.signalId, left, right });
        current.source = readRange({ signalId: current.source.signalId,
          left: Number(BigInt(current.slope) * BigInt(left) + offset), right: Number(BigInt(current.slope) * BigInt(right) + offset) });
      } else {
        const proofIds = [...new Set(next.aliasIds)];
        if (proofIds.length > policy.maximumAliasProofs) errors.report("interval.alias-proof-limit", "Alias evidence budget exceeded", next.requested);
        // Coalescing extends the interval without changing its affine offset.
        // Reuse the original JSON key for both deterministic order and sweep.
        current = { ...next, key, proofIds: new Set(proofIds.slice(0, policy.maximumAliasProofs)) };
        result.push(current);
      }
    }
  }
  for (const match of result) match.aliasIds = [...match.proofIds].sort(compareText);
  result.sort((a, b) => requestedStep * (a.requested.low - b.requested.low) || compareText(a.key, b.key));
  return result;
}

function sweepMatches(matches, requested, kind, policy, errors) {
  const events = new Map();
  const event = position => {
    if (!events.has(position)) events.set(position, []);
    return events.get(position);
  };
  event(BigInt(requested.low)); event(BigInt(requested.high) + 1n);
  for (const match of matches) {
    const key = match.key;
    event(BigInt(match.requested.low)).push({ key, match, delta: 1 });
    event(BigInt(match.requested.high) + 1n).push({ key, match, delta: -1 });
  }
  const positions = [...events.keys()].sort((a, b) => a < b ? -1 : a > b ? 1 : 0), active = new Map(), result = [];
  let sourceCount = 0;
  for (let i = 0; i + 1 < positions.length; i++) {
    for (const change of events.get(positions[i])) {
      if (change.delta > 0) active.set(change.key, change.match);
      else active.delete(change.key);
    }
    if (result.length >= policy.maximumSegments) {
      errors.report("interval.segment-limit", "Interval segment budget exceeded", requested); break;
    }
    const truncated = sourceCount + active.size > policy.maximumSegmentSources;
    if (truncated) errors.report("interval.segment-source-limit", "Interval segment membership budget exceeded", requested);
    const recordIds = truncated ? [] : [...new Set([...active.values()].map(match => match.recordId))].sort(compareText);
    if (!truncated) sourceCount += active.size;
    result.push({ left: Number(positions[i]), right: Number(positions[i + 1] - 1n), count: active.size, recordIds,
      [kind === "drivers" ? "driverCount" : "loadCount"]: active.size, ...(truncated ? { sourcesTruncated: true } : {}) });
  }
  if (requested.step === -1) return result.reverse().map(segment => ({ ...segment, left: segment.right, right: segment.left }));
  return result;
}

function queryResult(matches, segments, errors, stats) {
  return { matches: matches.map(match => ({ recordId: match.recordId, endpoint: match.endpoint,
    requested: { left: match.requested.left, right: match.requested.right },
    source: { signalId: match.source.signalId, left: match.source.left, right: match.source.right }, aliasIds: [...match.aliasIds] })),
    segments, partial: errors.partial, diagnostics: errors.diagnostics,
    diagnosticsTruncated: errors.truncated, stats };
}

function diagnosticCollector(policy, operation, initial = [], initiallyTruncated = false) {
  const diagnostics = [...initial], seen = new Set();
  let partial = initial.length > 0, truncated = initiallyTruncated;
  return { diagnostics, get partial() { return partial; }, get truncated() { return truncated; },
    report(code, reason, value = {}) {
      value = value && typeof value === "object" ? value : {};
      partial = true;
      const key = JSON.stringify([code, value.signalId, value.id, value.left, value.right]);
      if (seen.has(key)) return;
      seen.add(key);
      if (diagnostics.length >= policy.maximumDiagnostics) { truncated = true; return; }
      diagnostics.push({ code, operation, severity: "warning", partial: true, reason,
        ...(validId(value.signalId) ? { signalId: value.signalId } : {}),
        ...(validId(value.id) ? { recordId: value.id } : {}),
        ...(Number.isSafeInteger(value.left) ? { left: value.left } : {}),
        ...(Number.isSafeInteger(value.right) ? { right: value.right } : {}) });
    } };
}

function compareText(a, b) { return a < b ? -1 : a > b ? 1 : 0; }
function compareRecords(a, b) {
  // The JSON-quoted ID is the first ordering field. Serialize geometry only
  // on ties, and keep sort keys on the temporary entries, outside the tree.
  return compareText(a.idKey ??= JSON.stringify(a.record.id), b.idKey ??= JSON.stringify(b.record.id)) ||
    compareText(a.rangeKey ??= recordRangeKey(a.record), b.rangeKey ??= recordRangeKey(b.record));
}

function recordRangeKey(record) {
  return JSON.stringify([record.range || record.lhs, record.source || record.rhs]);
}
