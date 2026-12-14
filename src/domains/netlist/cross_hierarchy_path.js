import { createObjectRef, objectRefKey } from "../../contracts/object_ref.js";
import { pathError, SHOW_PATH_POLICY } from "../../contracts/show_path.js";
import { PriorityQueue } from "../../foundation/priority_queue.js";
import { buildModuleConnectivityTemplates } from "./hierarchy_connectivity.js";
import { createCrossHierarchyConnections } from "./cross_hierarchy_connections.js";
import { projectCrossHierarchyPath, describeCrossHierarchyState } from "./cross_hierarchy_path_projection.js";

export const CROSS_HIERARCHY_PATH_OPERATION = "show-path.cross-hierarchy";
export const CROSS_HIERARCHY_PATH_LIMITS = Object.freeze({
  maximumVisibleNodes: 256, maximumCrossedLevels: 16, maximumVisitedStates: 8192
});
const maximumLimits = { maximumVisibleNodes: 1024, maximumCrossedLevels: 64, maximumVisitedStates: 65536 };
const maxEndpointDepth = maximumLimits.maximumCrossedLevels;
const yieldEvery = 128;
const compareText = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const endpointKey = endpoint => JSON.stringify([objectRefKey(endpoint.ref), endpoint.signalSpan || null]);
const orderSearch = (a, b) => a.crossings - b.crossings || a.hops - b.hops || compareText(a.key, b.key);
const nextTask = () => new Promise(resolve => setTimeout(resolve, 0));

export async function queryCrossHierarchyPath(design, {
  templates, readTemplates, documentId, rootModuleName, starts = [], ends = [], through = [], limits = {},
  signal, yieldControl = nextTask, ...connectivityOptions
} = {}) {
  signal?.throwIfAborted();
  if (!documentId || !rootModuleName) throw pathError("invalid-scope", "Choose a design and hierarchy root.");
  starts = normalizeEndpoints(starts, documentId);
  ends = normalizeEndpoints(ends, documentId);
  through = normalizeEndpoints(through, documentId, true);
  if (!starts.length && !ends.length) throw pathError("empty-query", "Choose at least one start or end.");
  if (through.length && !(starts.length && ends.length)) throw pathError("invalid-endpoint",
    "An ordered path requires a start and an end.");
  limits = normalizeLimits(limits);
  const budget = createBudget(limits);
  const diagnostics = createDiagnostics(documentId, rootModuleName);
  // Give the caller a task boundary before touching any occurrence templates.
  await yieldControl();
  signal?.throwIfAborted();
  templates ||= readTemplates?.();
  signal?.throwIfAborted();
  templates ||= buildModuleConnectivityTemplates(design, connectivityOptions);
  signal?.throwIfAborted();
  if (!templates.has(rootModuleName)) throw pathError("invalid-scope", "The hierarchy root is unavailable.");
  const connection = createCrossHierarchyConnections(templates, rootModuleName, budget);
  let sinceYield = 0;
  const checkpoint = async () => {
    signal?.throwIfAborted();
    if (++sinceYield < yieldEvery) return;
    await yieldControl();
    signal?.throwIfAborted();
    sinceYield = 0;
  };
  const collect = async (group, side) => {
    const records = [];
    for (const endpoint of group) {
      const record = { endpoint, key: endpointKey(endpoint), states: new Map() };
      records.push(record);
      if (budget.exhausted) continue;
      for (const candidate of connection.endpointStates(endpoint, side)) {
        await checkpoint();
        if (candidate.issue) diagnostics.add(candidate.issue, candidate.state, endpoint.ref);
        else record.states.set(candidate.state.id, candidate.state);
        if (budget.exhausted) break;
      }
    }
    return records;
  };
  const startRecords = await collect(starts, "starts"), endRecords = await collect(ends, "ends");
  const checkpoints = [];
  for (const endpoint of through) {
    const record = (await collect([endpoint], "through"))[0];
    checkpoints.push(new Set(record?.states.keys()));
    if (budget.exhausted) break;
  }
  const forward = createWalk(startRecords, true, through.length, checkpoints, connection, budget, diagnostics, limits);
  const backward = createWalk(endRecords, false, through.length, checkpoints, connection, budget, diagnostics, limits);
  const walks = [starts.length && forward.walk(), ends.length && backward.walk()].filter(Boolean);
  // Interleave bounded work in both directions. A broad source cone cannot use
  // the entire budget before the end cone has a chance to prove any connection.
  while (walks.length && !budget.exhausted) {
    for (let index = walks.length - 1; index >= 0; index--) {
      await checkpoint();
      if (walks[index].next().done) walks.splice(index, 1);
      if (budget.exhausted) break;
    }
  }
  signal?.throwIfAborted();
  if (budget.exhausted) diagnostics.add(budget.exhausted);
  const { members, arcs, ordered, proof, connected } = intersectWalks(
    starts.length ? forward : null, ends.length ? backward : null, limits.maximumCrossedLevels, through.length);
  const searchIncomplete = diagnostics.hasBoundary;
  if (hasCycle(members, arcs)) diagnostics.add("combinational-cycle");
  // A one-sided walk has one entry per physical state. Use its stable order
  // before limiting the report, independently of the drawing budget.
  const terminals = starts.length && ends.length ? [] : ordered.filter(entry => entry.terminal);
  const automaticRecords = terminals.slice(0, SHOW_PATH_POLICY.maximumReportedEndpoints).map(({ state }) => {
    const endpoint = { ref: describeCrossHierarchyState(state, documentId, rootModuleName).objectRef };
    return { endpoint, key: endpointKey(endpoint), states: new Map([[state.id, state]]) };
  });
  const projected = projectCrossHierarchyPath({ documentId, rootModuleName, members, arcs, ordered, proof,
    startRecords, endRecords, automaticRecords, connected, searchIncomplete, maximumVisibleNodes: limits.maximumVisibleNodes });
  if (projected.truncated) diagnostics.add("visible-node-limit");
  const report = diagnostics.finish();
  const path = {
    ...projected.path, ...report, operation: CROSS_HIERARCHY_PATH_OPERATION,
    status: report.reasons.length ? "partial" : members.size ? "complete" : "no-path",
    startCount: starts.length || terminals.length, endCount: ends.length || terminals.length,
    endpointsTruncated: automaticRecords.length < terminals.length,
    limits, work: { ...budget.work }
  };
  const graph = { ...projected.graph, diagnostics: report.boundaryDiagnostics, path, pathEdgeIds: path.edgeIds };
  signal?.throwIfAborted();
  return { fullGraph: graph, visibleGraph: graph, path, projectionMap: projected.projectionMap };
}

function normalizeEndpoints(values, documentId, ordered = false) {
  if (!Array.isArray(values)) throw pathError("invalid-endpoint", "Choose a list of hierarchical endpoints.");
  if (values.length > SHOW_PATH_POLICY.maximumEndpoints) throw pathError("endpoint-limit", "Too many hierarchical endpoints.");
  const normalized = values.map(value => {
    let ref;
    try { ref = createObjectRef(value?.ref || value); } catch (error) {
      throw Object.assign(pathError("invalid-endpoint", "Choose a valid hierarchical endpoint."), { cause: error });
    }
    if (ref.documentId !== documentId || (ref.occurrencePath?.length || 0) > maxEndpointDepth ||
        !["cell", "pin", "net", "expression", "port", "input", "output"].includes(ref.kind)) {
      throw pathError("invalid-endpoint", "The endpoint does not belong to this design or supported scope.");
    }
    const span = value.signalSpan;
    if (!span) return { ref };
    const { signalId, left, right } = span;
    if (!signalId || typeof signalId !== "string" || !Number.isSafeInteger(left) || !Number.isSafeInteger(right) ||
        !Number.isSafeInteger(Math.abs(left - right) + 1)) {
      throw pathError("invalid-endpoint", "The endpoint signal range is invalid.");
    }
    return { ref, signalSpan: { signalId, left, right } };
  });
  return ordered ? normalized : [...new Map(normalized.map(value => [endpointKey(value), value])).entries()]
    .sort(([a], [b]) => compareText(a, b)).map(([, value]) => value);
}

function normalizeLimits(input) {
  const limits = {};
  for (const [key, fallback] of Object.entries(CROSS_HIERARCHY_PATH_LIMITS)) {
    const value = input?.[key] ?? fallback;
    if (!Number.isSafeInteger(value) || value < Number(key !== "maximumCrossedLevels") || value > maximumLimits[key]) {
      throw pathError("invalid-budget", `Invalid cross-hierarchy limit for ${key}.`);
    }
    limits[key] = value;
  }
  return limits;
}

function createBudget(limits) {
  const work = { visitedStates: 0, examinedConnections: 0, expandedOccurrences: 0 };
  const connectionLimit = limits.maximumVisitedStates * 12;
  return {
    work, exhausted: null,
    visit() {
      if (this.exhausted) return false;
      if (work.visitedStates === limits.maximumVisitedStates) {
        this.exhausted = "visited-state-limit";
        return false;
      }
      work.visitedStates++;
      return true;
    },
    scan(count) {
      if (this.exhausted) return false;
      if (work.examinedConnections + count > connectionLimit) {
        this.exhausted = "connection-work-limit";
        return false;
      }
      work.examinedConnections += count;
      return true;
    }
  };
}

function createWalk(records, forward, phaseCount, checkpoints, connection, budget, diagnostics, limits) {
  const reached = new Map(), arcs = new Map(), queue = new PriorityQueue(orderSearch), settled = new Set();
  const keyOf = (state, phase) => JSON.stringify([state.id, phase]);
  function admit(state, phase, crossings, hops, previous) {
    const key = keyOf(state, phase);
    const entry = { key, state, phase, crossings, hops, previous,
      endpointId: previous ? reached.get(previous).endpointId : state.id };
    const existing = reached.get(key);
    if (existing && orderSearch(entry, existing) >= 0) return existing;
    if (!existing && !budget.visit()) return null;
    reached.set(key, entry);
    queue.push(entry);
    return entry;
  }
  function* walk() {
    for (const record of records) for (const state of record.states.values()) {
      admit(state, forward ? 0 : phaseCount, 0, 0, null);
      yield;
      if (budget.exhausted) return;
    }
    while (queue.size) {
      const entry = queue.pop();
      if (settled.has(entry.key)) continue;
      settled.add(entry.key);
      const { state, phase } = entry;
      const checkpoint = checkpoints[forward ? phase : phase - 1];
      if (checkpoint?.has(state.id) && !connect({ state, relation: "through", crossings: 0 }, phase + (forward ? 1 : -1))) return;
      // Only a fully explored state without links or unresolved boundaries
      // proves a terminal. A queued state at a budget stop is not evidence.
      let terminal = true;
      for (const link of connection.neighbors(state, forward, entry.crossings < limits.maximumCrossedLevels)) {
        terminal = false;
        if (!budget.scan(1)) return;
        if (link.issue) diagnostics.add(link.issue, link.state || state);
        else if (!connect(link, phase)) return;
        yield;
      }
      if (terminal && !budget.exhausted) entry.terminal = true;
      yield;

      function connect(link, nextPhase) {
        const crossings = entry.crossings + link.crossings;
        if (crossings > limits.maximumCrossedLevels) {
          diagnostics.add("crossed-level-limit", state);
          return true;
        }
        const target = admit(link.state, nextPhase, crossings, entry.hops + 1, entry.key);
        if (!target) return false;
        const source = forward ? entry.key : target.key, sink = forward ? target.key : entry.key;
        const id = JSON.stringify([source, sink, link.relation]);
        arcs.set(id, { id, source, target: sink, relation: link.relation, crossings: link.crossings });
        return true;
      }
    }
  }
  return { reached, arcs, walk };
}

function intersectWalks(forward, backward, maximumCrossedLevels, endPhase) {
  const primary = forward || backward, members = new Map(), arcs = new Map();
  const connected = { starts: new Set(), ends: new Set() };
  for (const [key, entry] of primary.reached) {
    const reverse = forward && backward && backward.reached.get(key);
    if (forward && backward && (!reverse || entry.crossings + reverse.crossings > maximumCrossedLevels)) continue;
    members.set(key, entry);
    // At a budget stop the two walks may have met without reaching the
    // opposite seeds. Each meeting proves both origins. Other endpoints
    // qualify only on the correct side of the ordered checkpoints.
    if (forward) connected.starts.add(entry.endpointId);
    if (backward) connected.ends.add((reverse || entry).endpointId);
    if (entry.phase === 0) connected.starts.add(entry.state.id);
    if (entry.phase === endPhase) connected.ends.add(entry.state.id);
  }
  for (const walk of [forward, backward]) for (const [key, arc] of walk?.arcs || []) {
    if (!members.has(arc.source) || !members.has(arc.target)) continue;
    if (forward && backward && forward.reached.get(arc.source).crossings + arc.crossings +
        backward.reached.get(arc.target).crossings > maximumCrossedLevels) continue;
    arcs.set(key, arc);
  }
  const ordered = [...members.values()].sort(orderSearch);
  const proof = new Set();
  if (forward && backward && ordered.length) {
    const meeting = ordered.reduce((best, entry) => {
      const reverse = backward.reached.get(entry.key);
      const score = entry.hops + reverse.hops;
      return !best || score < best.score ? { key: entry.key, score } : best;
    }, null).key;
    for (const walk of [forward, backward]) {
      for (let entry = walk.reached.get(meeting); entry; entry = walk.reached.get(entry.previous)) proof.add(entry.key);
    }
  }
  return { members, arcs, ordered, proof, connected };
}

function hasCycle(members, arcs) {
  const inbound = new Map([...members.keys()].map(id => [id, 0])), neighbors = new Map();
  for (const { source, target } of arcs.values()) {
    inbound.set(target, inbound.get(target) + 1);
    if (!neighbors.has(source)) neighbors.set(source, []);
    neighbors.get(source).push(target);
  }
  const queue = [...inbound.keys()].filter(id => !inbound.get(id));
  for (let cursor = 0; cursor < queue.length; cursor++) {
    for (const target of neighbors.get(queue[cursor]) || []) {
      inbound.set(target, inbound.get(target) - 1);
      if (!inbound.get(target)) queue.push(target);
    }
  }
  return queue.length < inbound.size;
}

const reasons = {
  "missing-occurrence": "The specified hierarchy occurrence could not be resolved.",
  "missing-terminal": "The selected terminal is unavailable in this occurrence.",
  "unverified-terminal": "The terminal lacks a verified directional connection.",
  "unknown-pin-direction": "The connected pin has unknown or bidirectional flow.",
  "unknown-port-direction": "The module port has unknown or bidirectional flow.",
  "invalid-output-connection": "The output does not connect to a writable signal.",
  "unresolved-port-binding": "The actual signal and formal module port do not have a verified positional mapping.",
  "unresolved-signal-range": "The selected bit range is unavailable in the resolved signal connections.",
  "unconnected-net": "The selected signal has no resolved connections.",
  "unconnected-terminal": "The terminal has no resolved connection.",
  "blackbox-boundary": "The leaf cell does not provide verified internal dependencies.",
  "unverified-leaf-dependency": "A leaf output has no verified dependency for the selected terminal or lane.",
  "recursive-hierarchy": "Recursive module expansion stops at this occurrence.",
  "combinational-cycle": "The proven path intersects a directed logic cycle.",
  "multiple-drivers": "Multiple signal drivers prevent a verified directional path.",
  "missing-driver": "The signal has no verified driver.",
  "visited-state-limit": "The maximum visited state count was reached.",
  "connection-work-limit": "The maximum examined connection count was reached.",
  "crossed-level-limit": "The maximum number of crossed module levels was reached.",
  "visible-node-limit": "The visible node budget truncated the proven path."
};

function createDiagnostics(documentId, rootModuleName) {
  const codes = new Set(), seen = new Set(), boundaryDiagnostics = [];
  return {
    get hasBoundary() { return codes.size > 0; },
    add(code, state, origin) {
      codes.add(code);
      const detail = state ? describeCrossHierarchyState(state, documentId, rootModuleName) : { objectRef: origin };
      const key = JSON.stringify([code, detail.objectRef && objectRefKey(detail.objectRef)]);
      if (seen.has(key)) return;
      seen.add(key);
      if (boundaryDiagnostics.length >= SHOW_PATH_POLICY.maximumBoundaryDiagnostics) return;
      boundaryDiagnostics.push({
        ...detail, code, reason: reasons[code] || "The directional connection could not be verified.",
        operation: CROSS_HIERARCHY_PATH_OPERATION, rootModuleName, severity: "warning", partial: true
      });
    },
    finish() {
      // A fully explored cycle is partial without truncating the search.
      // Keep the existing limit code for clipped or unresolved boundaries.
      const cycleOnly = codes.size === 1 && codes.has("combinational-cycle");
      return {
        reasons: [...codes].sort(), boundaryDiagnostics, boundaryDiagnosticCount: seen.size,
        boundaryDiagnosticsTruncated: seen.size > boundaryDiagnostics.length,
        ...(seen.size ? { code: cycleOnly ? "show-path.partial" : "show-path.budget-truncated" } : {})
      };
    }
  };
}
