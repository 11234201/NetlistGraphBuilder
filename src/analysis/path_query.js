import { normalizeShowPath, pathError, SHOW_PATH_POLICY } from "../contracts/show_path.js";

const distanceInputs = new WeakMap();

export function createStartDistanceReader(input) {
  const read = id => input?.members.has(id)
    ? distancesFromStarts(input.nodes, input.order, input.members, [id]) : new Map();
  distanceInputs.set(read, input);
  return read;
}

// Keep only the selected vertices and arcs. Encoding this once preserves
// lazy per-source reports without transferring closures or a distance matrix.
export function pathDistanceData(read) {
  const input = distanceInputs.get(read);
  if (!input) return null;
  if (input.compact) return input;
  const { members, order } = input;
  const nodes = new Map();
  for (const id of members) {
    const node = input.nodes.get(id);
    nodes.set(id, { cost: node.cost,
      outgoing: node.outgoing.filter(arc => members.has(arc.target)).map(({ target }) => ({ target })),
      incoming: node.incoming.filter(arc => members.has(arc.source)).map(({ source }) => ({ source })) });
  }
  return { nodes, order, members, compact: true };
}

// Both adapters expose pin-accurate vertices and real wires. Internal gate
// arcs have no wire ID. Exactly one vertex on a gate traversal carries cost.
export function createPathIndex(vertices, arcs, endpoints, cuts, options) {
  const build = buildPathIndex(vertices, arcs, endpoints, cuts, options);
  let step;
  do { step = build.next(); } while (!step.done);
  return step.value;
}

// Adapters may project vertices and wires during construction instead of
// building two additional graph-sized arrays before the first yield.
export function* buildPathIndex(vertices, arcs, endpoints, cuts = [],
    { cycleReason = "combinational-cycle", vertexFor, arcFor } = {}) {
  checkPathBudget(vertices.length + arcs.length + cuts.length + endpoints.size);
  const nodes = new Map(), all = new Set();
  let scanned = 0;
  for (const source of vertices) {
    const vertex = vertexFor ? vertexFor(source) : source;
    nodes.set(vertex.id, { ...vertex, incoming: [], outgoing: [] });
    all.add(vertex.id);
    if (++scanned % 256 === 0) yield;
  }
  for (const source of arcs) {
    const arc = arcFor ? arcFor(source) : source;
    nodes.get(arc.source).outgoing.push(arc);
    nodes.get(arc.target).incoming.push(arc);
    if (++scanned % 256 === 0) yield;
  }
  for (const cut of cuts) {
    (nodes.get(cut.source).uncertainOutputs ||= []).push(cut);
    (nodes.get(cut.target).uncertainInputs ||= []).push(cut);
    if (++scanned % 256 === 0) yield;
  }
  const orderedIds = [...all].sort();
  // Sort sparse selections directly. For dense ones, filtering the already
  // sorted index costs less than another k log k sort.
  function orderedSubset(ids) {
    if (ids.size === orderedIds.length) return orderedIds;
    return ids.size * Math.log2(ids.size + 1) < orderedIds.length
      ? [...ids].sort() : orderedIds.filter((id) => ids.has(id));
  }
  let previousKey, previousResult;
  return { endpoints, query(value) {
    const query = normalizeShowPath(value);
    if (!query?.enabled) return null;
    const key = JSON.stringify(query);
    if (key === previousKey) return previousResult;
    const result = extract(query);
    previousKey = key; previousResult = result;
    return result;
  } };

  function extract(query) {
    const reasons = new Set(), diagnosticIds = new Set();
    let expandedCount = 0;
    const work = { reachableNodes: 0, reachableArcs: 0, memberNodes: 0, memberArcs: 0 };
    function expand(keys, role) {
      return keys.flatMap((key) => {
        const entry = endpoints.get(key);
        if (!entry) throw pathError("stale-endpoint", "Source endpoint is unavailable: " + key);
        if (entry.issue) reasons.add(entry.issue);
        const ids = entry[role];
        expandedCount += ids.length;
        checkPathBudget(expandedCount);
        if (!ids.length) throw pathError("invalid-direction", entry.label + " has no known " +
          (role === "starts" ? "output" : "input") + " endpoint.");
        return ids.map((id) => ({ id, key, name: entry.label, copyName: entry.copyName }));
      });
    }
    const starts = expand(query.starts, "starts"), ends = expand(query.ends, "ends");
    const startIds = new Set(starts.map((ref) => ref.id));
    const endPins = new Map(query.ends.map((key) => [key, new Set(endpoints.get(key).ends)]));
    for (const ref of starts) if (endPins.has(ref.key) && !endPins.get(ref.key).has(ref.id)) ends.push(ref);
    const downstream = starts.length ? reachable(nodes, [...startIds], true, work) : all;
    const targets = [...new Set(ends.map((ref) => ref.id))];
    const targetIds = new Set(targets);
    const upstream = ends.length ? reachable(nodes, targets, false, work) : all;
    const members = !starts.length ? upstream : !ends.length ? downstream :
      new Set([...downstream].filter((id) => upstream.has(id)));
    work.memberNodes = members.size;
    // Unproven connections can qualify coverage, but never become path members.
    const possibleUpstream = cuts.length && ends.length ? reachable(nodes, targets, false, work, true) : upstream;
    const uncertain = [], visitedUncertain = new Set();
    function inspectCuts(id) {
      for (const cut of nodes.get(id).uncertainOutputs || []) {
        if (!possibleUpstream.has(cut.target)) continue;
        if (cut.issue) reasons.add(cut.issue);
        if (nodes.get(cut.target).boundaryDiagnostic) diagnosticIds.add(cut.target);
        if (!visitedUncertain.has(cut.target)) { visitedUncertain.add(cut.target); uncertain.push(cut.target); }
      }
    }
    for (const id of (starts.length ? downstream : possibleUpstream)) {
      const node = nodes.get(id);
      if (node.issue && possibleUpstream.has(id)) reasons.add(node.issue);
      // An explicitly selected output is a legitimate source. Only attempted
      // traversal into its unknown inputs makes coverage partial.
      if (node.upstreamIssue && !startIds.has(id) && possibleUpstream.has(id)) {
        reasons.add(node.upstreamIssue);
        if (node.boundaryDiagnostic) diagnosticIds.add(id);
      }
      if (node.downstreamIssue && !targetIds.has(id) && possibleUpstream.has(id)) {
        reasons.add(node.downstreamIssue);
        if (node.boundaryDiagnostic) diagnosticIds.add(id);
      }
      if (starts.length) inspectCuts(id);
    }
    // Follow uncertainty junctions once, without traversing real wires beyond
    // the first unproven boundary or materializing input/output cross products.
    for (let i = 0; i < uncertain.length; i++) inspectCuts(uncertain[i]);
    // Unsupported connection expressions contain no structural references.
    // Do not infer edges from their text. They can, however, prevent a negative
    // answer for an endpoint outside the proven cone. Proven paths stay exact.
    const unprovenStarts = new Set(), unprovenEnds = new Set();
    if (starts.length && ends.length) {
      const unreachableStarts = starts.filter((ref) => !upstream.has(ref.id));
      const unreachableEnds = ends.filter((ref) => !downstream.has(ref.id));
      if (unreachableStarts.length || unreachableEnds.length) {
        const openInputs = [...upstream].filter((id) => nodes.get(id).unknownIncoming && !startIds.has(id));
        const affected = unreachableEnds.length && openInputs.length ? reachable(nodes, openInputs, true, work, false, upstream) : new Set();
        const affectedEnds = unreachableEnds.filter((ref) => affected.has(ref.id));
        if (openInputs.length && (unreachableStarts.length || affectedEnds.length)) {
          for (const ref of affectedEnds.length ? starts : unreachableStarts) unprovenStarts.add(ref.id);
          for (const ref of affectedEnds) unprovenEnds.add(ref.id);
          for (const id of openInputs) {
            reasons.add(nodes.get(id).upstreamIssue);
            if (nodes.get(id).boundaryDiagnostic) diagnosticIds.add(id);
          }
        }
      }
      if (unreachableEnds.length) {
        const openOutputs = [...downstream].filter((id) => nodes.get(id).unknownOutgoing && !targetIds.has(id));
        if (openOutputs.length) {
          const predecessors = reachable(nodes, openOutputs, false, work, false, downstream);
          for (const ref of starts) if (predecessors.has(ref.id)) unprovenStarts.add(ref.id);
          for (const ref of unreachableEnds) unprovenEnds.add(ref.id);
          for (const id of openOutputs) {
            reasons.add(nodes.get(id).downstreamIssue);
            if (nodes.get(id).boundaryDiagnostic) diagnosticIds.add(id);
          }
        }
      }
    }
    const order = topologicalOrder(nodes, members);
    if (order.length !== members.size) reasons.add(cycleReason);
    const orderedMembers = orderedSubset(members);
    const automatic = (direction) => orderedMembers.filter((id) => !nodes.get(id)[direction].length)
      .map((id) => ({ id, name: nodes.get(id).label }));
    const actualStarts = starts.length ? starts : automatic("incoming");
    const actualEnds = ends.length ? ends : automatic("outgoing");
    const endIds = ends.length ? targets : actualEnds.map((ref) => ref.id);
    const endCone = ends.length ? upstream : reachable(nodes, endIds, false, work, false, members);
    const remaining = distancesToTargets(nodes, endIds, cuts, endCone, ends.length ? possibleUpstream : undefined);
    for (const id of unprovenStarts) remaining.set(id, null);
    const distanceLabel = (ends.length ? "To selected end" : "To auto end") + ((query.ends.length || actualEnds.length) === 1 ? "" : "s");
    const relative = distancesFromStarts(nodes, order, members, actualStarts.map((s) => s.id), work);
    const displayNodes = new Set(), displayEdges = new Set();
    let unknownDistanceCount = 0;
    for (const id of members) {
      const node = nodes.get(id);
      if (node.displayId) {
        displayNodes.add(node.displayId);
        if (remaining.get(id) === null) unknownDistanceCount++;
      }
      for (const edge of node.outgoing) if (members.has(edge.target)) {
        work.memberArcs++;
        if (edge.wire) displayEdges.add(edge.wire);
      }
    }
    function row(ref, levels) {
      const node = nodes.get(ref.id);
      const level = levels.get(ref.id);
      const identity = ref.key && endpoints.get(ref.key)?.reportIdentity;
      return { ...ref, label: identity ? ref.name : node.label, ...(identity || node.identity ? { identity: identity || node.identity } : {}),
        displayId: node.displayId, reachable: members.has(ref.id),
        reachabilityUnknown: !members.has(ref.id) && (unprovenStarts.has(ref.id) || unprovenEnds.has(ref.id)),
        boundary: node.boundary, distanceLabel, toTarget: remaining.get(ref.id) ?? null, distanceUnknown: remaining.get(ref.id) === null,
        partial: members.has(ref.id) && !level, min: level?.min ?? null, max: level?.max ?? null };
    }
    const limit = SHOW_PATH_POLICY.maximumReportedEndpoints;
    const rows = (refs) => refs.slice(0, limit).map((ref) => row(ref, relative));
    const boundaryDiagnostics = orderedSubset(diagnosticIds)
      .slice(0, SHOW_PATH_POLICY.maximumBoundaryDiagnostics).map((id) => nodes.get(id).boundaryDiagnostic);
    return { work, unknownDistanceCount, nodeIds: displayNodes, edgeIds: displayEdges, reasons: [...reasons].sort(),
      boundaryDiagnostics, boundaryDiagnosticCount: diagnosticIds.size,
      boundaryDiagnosticsTruncated: diagnosticIds.size > boundaryDiagnostics.length,
      status: reasons.size ? "partial" : members.size ? "complete" : "no-path",
      starts: rows(actualStarts), ends: rows(actualEnds), startCount: actualStarts.length, endCount: actualEnds.length,
      endpointsTruncated: actualStarts.length > limit || actualEnds.length > limit,
      automaticStarts: !starts.length, automaticEnds: !ends.length,
      levels: new Map(orderedMembers.filter((id) => nodes.get(id).displayId).map((id) => [id, row({ id }, relative)])),
      // One source at a time, including automatically discovered sources.
      // Never materialize a sources-by-nodes distance matrix.
      fromStart: createStartDistanceReader({ nodes, order, members })
    };
  }
}

export function checkPathBudget(count) {
  if (count > SHOW_PATH_POLICY.maximumObjects) throw Object.assign(pathError("budget",
    `Show Path requires ${count} objects (limit ${SHOW_PATH_POLICY.maximumObjects}). Choose a smaller module.`),
    { pathContext: { objectCount: count, objectLimit: SHOW_PATH_POLICY.maximumObjects } });
}

function reachable(nodes, seeds, forward, work, includeCuts = false, members) {
  const seen = new Set(seeds), queue = [...seen];
  for (let i = 0; i < queue.length; i++) {
    const node = nodes.get(queue[i]);
    const arcs = forward ? node.outgoing : includeCuts && node.uncertainInputs
      ? node.incoming.concat(node.uncertainInputs) : node.incoming;
    if (work) { work.reachableNodes++; work.reachableArcs += arcs.length; }
    for (const edge of arcs) {
      const next = forward ? edge.target : edge.source;
      if (!seen.has(next) && (!members || members.has(next))) { seen.add(next); queue.push(next); }
    }
  }
  return seen;
}

// A selected end contributes a zero-length option. Continue through internal ends
// so the range also includes downstream selected ends.
function distancesToTargets(nodes, targets, cuts, cone, possibleCone) {
  const targetSet = new Set(targets), values = new Map();
  for (const id of topologicalOrder(nodes, cone, true)) {
    const isTarget = targetSet.has(id);
    let min = isTarget ? 0 : Infinity, max = isTarget ? 0 : -Infinity;
    for (const arc of nodes.get(id).outgoing) {
      const next = values.get(arc.target);
      if (!next) continue;
      const cost = nodes.get(arc.target).cost || 0;
      min = Math.min(min, cost + next.min);
      max = Math.max(max, cost + next.max);
    }
    values.set(id, { min, max });
  }
  // Cycles and uncertain connections matter only when they can reach a target.
  for (const id of cone) if (!values.has(id)) values.set(id, null);
  if (cuts.length) {
    const possible = possibleCone ?? reachable(nodes, targets, false, undefined, true);
    const uncertain = cuts.filter((arc) => possible.has(arc.target)).map((arc) => arc.source);
    for (const id of reachable(nodes, uncertain, false)) values.set(id, null);
  }
  return values;
}

function topologicalOrder(nodes, members, reverse = false) {
  const predecessors = reverse ? "outgoing" : "incoming", predecessor = reverse ? "target" : "source";
  const successors = reverse ? "incoming" : "outgoing", successor = reverse ? "source" : "target";
  const pending = new Map(), queue = [];
  for (const id of members) {
    let count = 0;
    for (const arc of nodes.get(id)[predecessors]) if (members.has(arc[predecessor])) count++;
    pending.set(id, count);
    if (!count) queue.push(id);
  }
  for (let i = 0; i < queue.length; i++) for (const arc of nodes.get(queue[i])[successors]) {
    const next = arc[successor];
    if (!members.has(next)) continue;
    const count = pending.get(next) - 1;
    pending.set(next, count);
    if (!count) queue.push(next);
  }
  return queue;
}

function distancesFromStarts(nodes, order, members, seeds, work) {
  if (order.length === members.size) return distances(nodes, order, members, seeds);
  // An upstream cycle may belong to the result without being reachable from
  // any actual start. It must not block distances along the starts' own cone.
  const cone = reachable(nodes, seeds.filter((id) => members.has(id)), true, work, false, members);
  const result = distances(nodes, topologicalOrder(nodes, cone), cone, seeds);
  for (const id of cone) if (!result.has(id)) result.set(id, null);
  return result;
}

function distances(nodes, order, members, seeds) {
  const values = new Map();
  for (const id of seeds) if (members.has(id)) values.set(id, { min: 0, max: 0 });
  const result = new Map();
  for (const id of order) {
    const value = values.get(id);
    if (!value) continue;
    result.set(id, value);
    for (const arc of nodes.get(id).outgoing) {
      if (!members.has(arc.target)) continue;
      const cost = nodes.get(arc.target).cost || 0;
      const old = values.get(arc.target);
      values.set(arc.target, { min: Math.min(old?.min ?? Infinity, value.min + cost),
        max: Math.max(old?.max ?? -Infinity, value.max + cost) });
    }
  }
  return result;
}
