import { createSignalIntervalIndex, normalizeSignalIntervalPolicy, summarizeSignalIntervalMatches } from "./signal_interval_index.js";
import { querySignalSequence } from "./signal_sequence.js";
import { collectionRecordBudget, exceededRecordBudget } from "./connection_record_budget.js";
import { connectionKey } from "./connection_key.js";

const cached = new WeakMap();
const slotKey = endpoint => connectionKey(endpoint.nodeId, endpoint.rawPin || endpoint.pin);

export function getSignalConnectionQuery(graph) {
  if (!graph?.signalConnections) return null;
  const facts = graph.signalConnections;
  const identity = [facts, facts.drivers, facts.drivers?.length, facts.loads, facts.loads?.length,
    facts.aliases, facts.aliases?.length, facts.wiring, facts.wiring?.length, facts.signalIds, facts.signalRanges,
    facts.recordBudget, facts.diagnostics, facts.diagnostics?.length, facts.diagnosticsTruncated,
    graph.nodes, graph.nodes?.length];
  const previous = cached.get(graph);
  if (previous && identity.every((value, index) => previous.identity[index] === value)) return previous.query;
  const query = createSignalConnectionQuery(graph);
  cached.set(graph, { identity, query });
  return query;
}

// Functions stay in this transient query service. The graph artifact remains
// data-only and may be snapshotted, sent to a Worker or persisted independently.
export function createSignalConnectionQuery(graph, options = {}) {
  const facts = graph.signalConnections || {}, policy = normalizeSignalIntervalPolicy(options);
  const signalIds = new Set(Object.values(facts.signalIds || {}));
  const declaredRanges = facts.signalRanges || {};
  const wiringById = new Map(), pseudoDrivers = [], pseudoLoads = [];
  const setupDiagnostics = (facts.diagnostics || []).slice(0, policy.maximumDiagnostics);
  let setupTruncated = !!facts.diagnosticsTruncated || facts.diagnostics?.length > policy.maximumDiagnostics;
  const setupWarning = (code, reason, range) => {
    if (addDiagnostic(setupDiagnostics, policy, code, reason, range)) setupTruncated = true;
  };
  const signalId = sequence => Object.hasOwn(facts.signalIds || {}, sequence.rootName)
    ? facts.signalIds[sequence.rootName] : sequence.signalId;
  const ref = sequence => {
    const id = signalId(sequence);
    return id ? { signalId: id, left: sequence.left ?? 0, right: sequence.right ?? 0 } : null;
  };
  let entries = (facts.drivers?.length || 0) + (facts.loads?.length || 0) + (facts.aliases?.length || 0);
  // The direct interval index rejects an oversized batch atomically. Extra
  // wiring records are instead reserved one by one in stable assignment order.
  let recordBudget = collectionRecordBudget(facts);
  if (!recordBudget && entries > policy.maximumRecords) {
    recordBudget = exceededRecordBudget("query", policy.maximumRecords, 0, entries);
  }
  let limited = !!recordBudget;
  const append = (target, value) => {
    if (entries >= policy.maximumRecords) {
      recordBudget = exceededRecordBudget("query", policy.maximumRecords, entries, entries + 1);
      limited = true;
      return;
    }
    target.push(value); entries++;
  };
  for (const wiring of [...(facts.wiring || [])].sort((a, b) => String(a.id).localeCompare(String(b.id)))) {
    if (limited) break;
    const width = intervalWidth(wiring.lhs);
    if (!width || width !== wiring.rhs?.width) {
      setupWarning("signal.wiring-invalid", "Wiring positions have incompatible widths", wiring.lhs);
      continue;
    }
    wiringById.set(wiring.id, wiring);
    const endpoint = { kind: "wiring", wiringId: wiring.id };
    const positionId = JSON.stringify(["wiring-position", wiring.id]);
    append(pseudoDrivers, { id: JSON.stringify(["wiring", wiring.id]), ...wiring.lhs,
      source: { signalId: positionId, left: 0, right: width - 1 }, endpoint });
    if (limited) break;
    const queried = querySignalSequence(wiring.rhs, { maximumSegments: Math.min(policy.maximumMatches, policy.maximumQuerySteps) });
    if (queried.issue) setupWarning("signal.wiring-budget", queried.issue, wiring.lhs);
    const pendingRuns = queried.runs.map(run => ({ ...run, repeats: [] }));
    for (let cursor = 0; cursor < pendingRuns.length && !limited; cursor++) {
      if (cursor >= policy.maximumQuerySteps) { limited = true; break; }
      const run = pendingRuns[cursor];
      if (run.segment.kind === "repeat") {
        if (run.repeats.length >= policy.maximumAliasDepth) {
          setupWarning("signal.wiring-budget", "Nested repetition depth exceeded", wiring.lhs); continue;
        }
        const selected = querySignalSequence(run.segment.item, { maximumSegments: Math.min(policy.maximumMatches, policy.maximumQuerySteps - cursor) });
        if (selected.issue) setupWarning("signal.wiring-budget", selected.issue, wiring.lhs);
        const repeats = [...run.repeats, { count: run.segment.count, width: run.segment.item.width }];
        for (const item of selected.runs) {
          if (pendingRuns.length >= policy.maximumQuerySteps) { limited = true; break; }
          pendingRuns.push({ ...item, sequencePosition: run.sequencePosition + item.sequencePosition, repeats });
        }
        continue;
      }
      if (run.segment.kind !== "reference") continue;
      const range = ref(run.segment);
      if (!range) { setupWarning("signal.wiring-unavailable", "Wiring reference identity is unavailable", wiring.lhs); continue; }
      const position = run.sequencePosition;
      append(pseudoLoads, { id: JSON.stringify(["wiring-load", wiring.id, position]), ...range,
        source: { signalId: positionId, left: position, right: position + run.segment.width - 1 },
        endpoint: { ...endpoint, ...(run.repeats.length ? { repeat: { ...run.repeats[0], nested: run.repeats.slice(1) } } : {}) } });
    }
  }
  if (recordBudget) {
    // Keep the module-wide cause available even when unrelated diagnostics
    // filled the sample, including after loading an older graph snapshot.
    const code = "interval.record-limit";
    const existing = setupDiagnostics.findIndex(item => item.code === code);
    const warning = recordBudget.stage === "collection"
      ? facts.diagnostics?.find(item => item.code === code) ?? {
        operation: "netlist.connections.collect", reason: "connection-record-budget" }
      : { operation: "netlist.signal-query", reason: entries > policy.maximumRecords
        ? "Interval record budget exceeded" : "Wiring query record budget exceeded" };
    const index = existing >= 0 ? existing : Math.min(setupDiagnostics.length, policy.maximumDiagnostics - 1);
    if (existing < 0 && index < setupDiagnostics.length) setupTruncated = true;
    setupDiagnostics[index] = { ...warning, code, recordBudget, severity: "warning", partial: true };
  } else if (limited) {
    setupWarning("signal.wiring-budget", "Wiring query step budget exceeded");
  } else if (!Array.isArray(facts.drivers) && !Array.isArray(facts.loads)) {
    // Older display projections can carry just names and ranges. An absent
    // index is not evidence that a selected bit has no driver or load.
    setupWarning("signal.records-unavailable", "Interval records are unavailable");
  }
  const budgetFields = recordBudget ? { recordBudget } : {};
  const index = createSignalIntervalIndex({ drivers: [...(facts.drivers || []), ...pseudoDrivers],
    loads: [...(facts.loads || []), ...pseudoLoads], aliases: facts.aliases || [] }, policy);
  const nodes = new Map((graph.nodes || []).map(node => [node.id, node]));
  const slots = new Map();
  for (const record of [...(facts.drivers || []), ...(facts.loads || [])]) {
    const endpoint = record.endpoint;
    if (!endpoint?.nodeId) continue;
    const key = slotKey(endpoint), source = record.source || record;
    if (!intervalWidth(source)) continue;
    if (!slots.has(key)) slots.set(key, { endpoint, left: Math.min(source.left, source.right), right: Math.max(source.left, source.right) });
    const slot = slots.get(key);
    slot.left = Math.min(slot.left, source.left, source.right); slot.right = Math.max(slot.right, source.left, source.right);
  }
  const lanes = new Map();
  const unresolvedSlots = new Set();
  for (const node of graph.nodes || []) for (const endpoint of node.pinEndpoints || []) {
    const key = connectionKey(node.id, endpoint.rawPin || undefined);
    if (endpoint.unresolved) { unresolvedSlots.add(key); continue; }
    if (!Number.isSafeInteger(endpoint.sequenceIndex)) continue;
    if (!lanes.has(key)) lanes.set(key, []);
    lanes.get(key).push(endpoint);
  }
  for (const values of lanes.values()) values.sort((a, b) => a.sequenceIndex - b.sequenceIndex);

  function query(range, kind) {
    if (!intervalWidth(range) || typeof range?.signalId !== "string" || !range.signalId) {
      const invalid = kind === "drivers" ? index.queryDrivers(range) : index.queryLoads(range);
      return recordBudget ? { ...invalid, recordBudget } : invalid;
    }
    const diagnostics = [...setupDiagnostics], matches = [], visited = new Set();
    const requestedRange = { left: range.left, right: range.right };
    // Only composed wiring can enqueue another range. Preserve the full JSON
    // identity of caller-supplied ranges, including optional metadata.
    const firstKey = wiringById.size ? JSON.stringify([range, requestedRange]) : null;
    const pending = [{ current: range, requested: requestedRange, key: firstKey, history: [], aliasIds: [] }];
    let diagnosticsTruncated = setupTruncated;
    let partial = setupDiagnostics.length > 0 || diagnosticsTruncated, steps = 0, treeVisits = 0, aliasTransitions = 0, stopped = false;
    const report = (code, reason, reference = range) => {
      partial = true;
      if (addDiagnostic(diagnostics, policy, code, reason, reference)) diagnosticsTruncated = true;
    };
    for (let cursor = 0; cursor < pending.length && !stopped; cursor++) {
      const state = pending[cursor], key = state.key;
      if (visited.has(key)) continue;
      visited.add(key);
      if (steps >= policy.maximumQuerySteps) { report("interval.query-budget", "Composed wiring query budget exceeded"); break; }
      const result = kind === "drivers" ? index.queryDrivers(state.current, { maximumQuerySteps: policy.maximumQuerySteps - steps })
        : index.queryLoads(state.current, { maximumQuerySteps: policy.maximumQuerySteps - steps });
      steps += result.stats.steps; treeVisits += result.stats.treeVisits; aliasTransitions += result.stats.aliasTransitions;
      partial ||= result.partial;
      diagnosticsTruncated ||= result.diagnosticsTruncated;
      for (const item of result.diagnostics) report(item.code, item.reason, item);
      for (const match of result.matches) {
        if (steps >= policy.maximumQuerySteps || matches.length >= policy.maximumMatches) {
          report("interval.query-budget", "Composed wiring output budget exceeded"); stopped = true; break;
        }
        steps++;
        const requested = mapPositions(state.current, state.requested, match.requested);
        const proofIds = [...new Set([...state.aliasIds, ...match.aliasIds])].slice(0, policy.maximumAliasProofs);
        if (match.endpoint?.kind !== "wiring") {
          matches.push({ ...match, requested, aliasIds: proofIds }); continue;
        }
        const wiring = wiringById.get(match.endpoint.wiringId);
        if (!wiring) { report("signal.wiring-unavailable", "Wiring source is unavailable"); continue; }
        if (kind === "loads") {
          if (match.endpoint.repeat) {
            matches.push(boundaryMatch(match, requested, proofIds, { repeat: match.endpoint.repeat, reason: "repeated-load" }));
            report("signal.wiring-boundary", "Repeated load positions remain a compact boundary");
          } else {
            const step = wiring.lhs.left <= wiring.lhs.right ? 1 : -1;
            enqueue({ signalId: wiring.lhs.signalId, left: wiring.lhs.left + step * match.source.left,
              right: wiring.lhs.left + step * match.source.right }, requested, state, [...proofIds, wiring.id]);
          }
          continue;
        }
        const start = Math.min(match.source.left, match.source.right), width = intervalWidth(match.source);
        const selected = querySignalSequence(wiring.rhs, { start, width,
          maximumSegments: Math.min(policy.maximumMatches - matches.length, Math.max(0, policy.maximumQuerySteps - steps)) });
        if (selected.issue) report("signal.wiring-budget", selected.issue);
        for (const run of selected.runs) {
          if (steps >= policy.maximumQuerySteps) { report("interval.query-budget", "Wiring fragment budget exceeded"); stopped = true; break; }
          steps++;
          const positions = { left: run.sequencePosition, right: run.sequencePosition + run.segment.width - 1 };
          const piece = mapPositions(match.source, requested, positions);
          if (run.segment.kind === "reference" && ref(run.segment)) {
            enqueue(ref(run.segment), piece, state, [...proofIds, wiring.id]);
          } else {
            matches.push(boundaryMatch(match, piece, [...proofIds, wiring.id], { reason: run.segment.kind, sequencePosition: run.sequencePosition,
              ...(wiring.extension && { extension: wiring.extension, assignmentId: wiring.assignmentId,
                position: wiring.position + run.sequencePosition }),
              ...(run.segment.kind === "repeat" && run.segment.item.kind === "reference" && { repeatSource: ref(run.segment.item) }),
              ...(run.segment.kind === "repeat" ? { repeat: { count: run.segment.count, width: run.segment.item.width } } : {}),
              ...(run.segment.kind === "fill" || run.segment.kind === "literal" ? { fill: { digits: run.segment.digits, width: run.segment.width } } : {}) }));
            report("signal.wiring-boundary", "The source remains a compact wiring boundary");
          }
        }
      }
    }
    const summarized = summarizeSignalIntervalMatches(range, matches, { ...policy, kind });
    partial ||= summarized.partial;
    diagnosticsTruncated ||= summarized.diagnosticsTruncated;
    for (const item of summarized.diagnostics) report(item.code, item.reason, item);
    let physicalCount = 0;
    for (const match of summarized.matches) {
      const endpoint = match.endpoint, key = endpoint?.nodeId ? slotKey(endpoint) : null;
      const slot = slots.get(key);
      const sourceLow = Math.min(match.source.left, match.source.right), sourceHigh = Math.max(match.source.left, match.source.right);
      match.projections = [];
      if (endpoint?.kind === "wiring" || !nodes.has(endpoint?.nodeId) || endpoint?.boundary || endpoint?.repeat || endpoint?.fill) {
        match.proof = { kind: "boundary", ...(endpoint?.intervalProof || {}), ...(endpoint?.repeat ? { repeat: endpoint.repeat } : {}) };
      } else if (endpoint.detailed) {
        const values = lanes.get(key) || [];
        let projectedWidth = 0;
        for (let i = lowerBound(values, sourceLow); i < values.length && values[i].sequenceIndex <= sourceHigh; i++) {
          const lane = values[i], position = lane.sequenceIndex;
          const width = lane.width ?? 1, last = position + width - 1;
          // A compact lane represents a whole range on one displayed pin.
          if (last > sourceHigh || lane.connectionRepetitions?.length) continue;
          if (++physicalCount > policy.maximumMatches) { report("signal.projection-budget", "Physical slot proof budget exceeded"); break; }
          const positions = match.source.left <= match.source.right ? { left: position, right: last } : { left: last, right: position };
          const selected = mapPositions(match.source, match.requested, positions);
          match.projections.push({ nodeId: endpoint.nodeId, pin: lane.pin, rawPin: endpoint.rawPin, requested: selected,
            source: { signalId: match.source.signalId, ...positions } });
          projectedWidth += width;
        }
        match.proof = { kind: projectedWidth === intervalWidth(match.source) ? "exact-slot" : "boundary" };
      } else if (slot && sourceLow === slot.left && sourceHigh === slot.right &&
          !unresolvedSlots.has(key)) {
        if (++physicalCount <= policy.maximumMatches) {
          match.projections.push({ nodeId: endpoint.nodeId, pin: endpoint.pin, rawPin: endpoint.rawPin,
            requested: match.requested, source: match.source });
          match.proof = { kind: "exact-slot" };
        } else { report("signal.projection-budget", "Physical slot proof budget exceeded"); match.proof = { kind: "boundary" }; }
      } else match.proof = { kind: "boundary", reason: "partial-display-slot" };
      if (match.proof.kind === "boundary") report("signal.range-boundary", "The selected interval has no complete physical display slot");
    }
    return { ...summarized, partial, diagnostics, diagnosticsTruncated, ...budgetFields,
      stats: { ...summarized.stats, steps, treeVisits, aliasTransitions, physicalEndpoints: physicalCount } };

    function enqueue(current, requested, state, aliasIds) {
      if ((requested.left <= requested.right) !== (range.left <= range.right)) {
        current = { ...current, left: current.right, right: current.left };
        requested = { left: requested.right, right: requested.left };
      }
      const nextKey = JSON.stringify([current, requested]);
      const currentKey = state.key;
      if (nextKey === currentKey || state.history.includes(nextKey)) { report("interval.alias-cycle", "Wiring branch revisits the same position mapping", current); return; }
      if (state.history.length >= policy.maximumAliasDepth) { report("interval.alias-depth-limit", "Wiring traversal depth exceeded", current); return; }
      pending.push({ current, requested, key: nextKey, history: [...state.history, currentKey], aliasIds });
    }
  }
  return Object.freeze({ policy, ...budgetFields,
    resolveRange(reference) {
      if (typeof reference !== "string") return null;
      // Canonical escaped scalars may look like a vector selector. Resolve
      // complete identities before interpreting brackets as a range.
      if (signalIds.has(reference)) {
        const range = Object.hasOwn(declaredRanges, reference) ? declaredRanges[reference] : null;
        return range ? { signalId: reference, left: range.msb, right: range.lsb } : null;
      }
      const selected = /^(.*)\[(-?\d+)(?::(-?\d+))?\]$/.exec(reference);
      if (!selected || !signalIds.has(selected[1])) return null;
      const left = Number(selected[2]), right = Number(selected[3] ?? selected[2]);
      return intervalWidth({ left, right }) ? { signalId: selected[1], left, right } : null;
    },
    physicalSlots: Object.freeze([...slots.values()].map(slot => Object.freeze({ ...slot, endpoint: Object.freeze({ ...slot.endpoint }) }))),
    queryDrivers: range => query(range, "drivers"), queryLoads: range => query(range, "loads"),
    query(range) {
      const drivers = query(range, "drivers"), loads = query(range, "loads");
      return { range: { ...range }, drivers, loads, partial: drivers.partial || loads.partial, ...budgetFields };
    }
  });
}

function boundaryMatch(match, requested, aliasIds, proof) {
  const width = intervalWidth(requested);
  const position = proof.sequencePosition ?? Math.min(match.source.left, match.source.right);
  const forward = match.source.left <= match.source.right;
  return { ...match, requested, source: { signalId: match.source.signalId,
    left: forward ? position : position + width - 1, right: forward ? position + width - 1 : position }, aliasIds,
    endpoint: { ...match.endpoint, intervalProof: proof } };
}

function intervalWidth(range) {
  if (!Number.isSafeInteger(range?.left) || !Number.isSafeInteger(range?.right)) return null;
  const width = Math.abs(range.left - range.right) + 1;
  return Number.isSafeInteger(width) ? width : null;
}

function mapPositions(from, to, selected) {
  const step = (from.left <= from.right ? 1 : -1) * (to.left <= to.right ? 1 : -1);
  const map = position => Number(BigInt(to.left) + BigInt(step) * (BigInt(position) - BigInt(from.left)));
  return { left: map(selected.left), right: map(selected.right) };
}

function lowerBound(values, position) {
  let left = 0, right = values.length;
  while (left < right) { const middle = Math.floor((left + right) / 2);
    if (values[middle].sequenceIndex < position) left = middle + 1; else right = middle; }
  return left;
}

function addDiagnostic(target, policy, code, reason, range = {}) {
  if (target.some(item => item.code === code && item.signalId === range?.signalId)) return false;
  if (target.length >= policy.maximumDiagnostics) return true;
  target.push({ code, reason, severity: "warning", partial: true, operation: "netlist.signal-query",
    ...(range?.signalId ? { signalId: range.signalId } : {}) });
  return false;
}
