import { normalizeHierarchicalName, unescapeSlashes, normalizePinName } from "./timing_names.js";
import { TIMING_SAMPLE_LIMIT } from "./timing_diagnostics.js";
import { isPreferredTimingRecord } from "./timing_records.js";

export function buildNetSourceIndex(graph, { querySignalDrivers = null, resolveSignalRange = null } = {}) {
  const nodeById = new Map(graph.nodes.map((node) => [node.id, node]));
  const assignLhsToRhs = new Map();
  const knownNets = new Map();
  const names = new Map();
  const nameAliases = [];
  const directDriversByNet = new Map();
  const ambiguousDrivers = new Map();
  const aliasNodesByNet = new Map();
  // With the interval identity table missing, a named vector can still
  // resolve via ordinary edges. Keep that evidence separate from scalars.
  const recordBudget = graph.signalConnections?.recordBudget ??
    (graph.signalConnections?.diagnostics?.some(item => item.code === "interval.record-limit")
      ? { stage: "collection" } : null);
  const incompleteNets = recordBudget && new Set();
  function addDriver(net, driver) {
    if (!net) return;
    if (aliasNodesByNet.has(net)) {
      if (!ambiguousDrivers.has(net)) ambiguousDrivers.set(net, new Set(aliasNodesByNet.get(net)));
      ambiguousDrivers.get(net).add(driver.nodeId);
    }
    const previous = directDriversByNet.get(net);
    if (!previous) { directDriversByNet.set(net, driver); return; }
    if (previous.nodeId === driver.nodeId && previous.pin === driver.pin) return;
    if (!ambiguousDrivers.has(net)) ambiguousDrivers.set(net, new Set([previous.nodeId]));
    ambiguousDrivers.get(net).add(driver.nodeId);
  }


  for (const node of graph.nodes) {
    const pairs = node.kind !== "assign" ? [] : node.assignConnections === undefined
      ? [{ lhs: { name: node.ref?.lhs }, rhs: { name: node.ref?.rhs } }] : node.assignConnections;
    for (const { lhs, rhs } of pairs) {
      if (!lhs?.name || !rhs?.name || lhs.unresolved || rhs.unresolved) continue;
      if (!aliasNodesByNet.has(lhs.name)) aliasNodesByNet.set(lhs.name, new Set());
      const aliases = aliasNodesByNet.get(lhs.name);
      aliases.add(node.id);
      if (aliases.size > 1) ambiguousDrivers.set(lhs.name, new Set(aliases));
      assignLhsToRhs.set(lhs.name, rhs.name);
      names.set(lhs.name, lhs.name); names.set(rhs.name, rhs.name);
      nameAliases.push([lhs.displayName, lhs.name], [rhs.displayName, rhs.name]);
    }
    if (node.kind === "input") {
      const netName = node.ref?.name || node.label;
      if (netName) {
        names.set(netName, netName);
        nameAliases.push([node.ref?.displayName || node.label, netName]);
        addDriver(netName, {
          nodeId: node.id,
          nodeKind: "input",
          pin: node.ref?.displayName || node.label
        });
      }
    }
  }

  for (const edge of graph.edges || []) {
    if (!edge.net) continue;
    if (incompleteNets && edge.signalSpan) incompleteNets.add(edge.net);
    names.set(edge.net, edge.net);
    nameAliases.push([edge.label, edge.net]);

    const sourceNode = nodeById.get(edge.source);
    if (!sourceNode || sourceNode.kind === "assign") continue;
    if (sourceNode.kind === "cell" || sourceNode.kind === "input") {
      const driverInfo = {
        nodeId: sourceNode.id,
        nodeKind: sourceNode.kind,
        pin: edge.sourcePin || sourceNode.label
      };
      addDriver(edge.net, driverInfo);
    }
  }

  // Display normalization is a lookup convenience, never a physical-net union.
  // A qualified escaped scalar must not overwrite an actual vector-bit key.
  for (const name of names.keys()) knownNets.set(name, name);
  const ambiguousAliases = new Set();
  for (const [label, canonical] of [...names].concat(nameAliases)) {
    for (const alias of new Set([String(label || "").trim(), normalizeHierarchicalName(label)])) {
      if (!alias || names.has(alias) || ambiguousAliases.has(alias)) continue;
      if (knownNets.has(alias) && knownNets.get(alias) !== canonical) {
        knownNets.delete(alias); ambiguousAliases.add(alias);
      } else knownNets.set(alias, canonical);
    }
  }

  function resolveRootNet(normNet) {
    let current = knownNets.get(normNet) || normNet;
    const visited = new Set();
    while (assignLhsToRhs.has(current) && !visited.has(current)) {
      visited.add(current);
      current = assignLhsToRhs.get(current);
    }
    return current;
  }

  return {
    knownNets,
    directDriversByNet, ambiguousDrivers, nodeById, querySignalDrivers, resolveSignalRange,
    incompleteNets, recordBudget,
    resolveRootNet
  };
}

export function resolveSignalTimingDrivers(netTopology, range) {
  return typeof netTopology.querySignalDrivers === "function" ? netTopology.querySignalDrivers(range) : null;
}

export function tryAnnotateNet(record, candidates, netTopology, netTiming, cellPinGroups, portTimingByNodeId, diagnostics, unit) {
  let rangeAttempt = record.signalRange ? { range: record.signalRange, text: record.point, occurrenceKey: "" } : null;
  if (!rangeAttempt) for (const candidate of candidates) {
    const range = netTopology.resolveSignalRange?.(candidate.text);
    if (range) { rangeAttempt = { range, text: candidate.text, occurrenceKey: candidate.occurrenceKey }; break; }
    // A proven scalar identity wins over later normalized vector candidates.
    if (netTopology.knownNets.has(candidate.text)) break;
  }
  if (rangeAttempt) {
    const { range, text, occurrenceKey } = rangeAttempt;
    const resolved = resolveSignalTimingDrivers(netTopology, range);
    if (resolved) {
      const affected = resolved.matches.filter(match => match.endpoint?.nodeId)
        .slice(0, TIMING_SAMPLE_LIMIT).map(match => ({ node: netTopology.nodeById.get(match.endpoint.nodeId) }));
      if (resolved.segments.some(segment => segment.count > 1)) {
        diagnostics.unresolvedGroup("multiple-net-drivers", { firstRecord: record, recordCount: 1, fullPath: record.point }, affected);
        return { occurrenceKey: occurrenceKey || "", targetKind: "net" };
      }
      if (resolved.partial) diagnostics.unresolvedGroup("partial-signal-range",
        { firstRecord: record, recordCount: 1, fullPath: record.point }, affected);
      const physicalDrivers = new Map();
      // Partial query records cannot establish a unique physical driver.
      // Keep the net measurement and observed ranges for inspection.
      for (const match of resolved.recordBudget ? [] : resolved.matches) {
        if (match.endpoint?.kind === "wiring" || match.endpoint?.boundary || match.endpoint?.repeat) continue;
        for (const endpoint of match.projections || []) {
          const node = netTopology.nodeById.get(endpoint.nodeId);
          physicalDrivers.set(JSON.stringify([endpoint.nodeId, endpoint.pin]), endpoint);
          if (node?.kind === "input") {
            const existing = portTimingByNodeId.get(node.id);
            if (!existing || (existing.sourceKind !== "port" && isPreferredTimingRecord(record, existing))) {
              portTimingByNodeId.set(node.id, { ...record, sourceKind: "net", sourceNet: record.point });
            }
          }
          else if (node?.kind === "cell" && endpoint.pin) addDriverCellPinTiming(cellPinGroups, node.id, endpoint.pin, record, record.point);
        }
      }
      const driver = physicalDrivers.size === 1 ? physicalDrivers.values().next().value : null;
      const netEntry = { net: text, point: record.point, rootNet: range.signalId, unit,
        signalRange: { ...range }, slack: record.slack, at: record.at, rt: record.rt,
        slackDerived: Boolean(record.slackDerived), delay: record.delay ?? null, slew: record.slew ?? null, edge: record.edge ?? null,
        driverNodeId: driver?.nodeId || null, driverPin: driver?.pin || null,
        driverRanges: resolved.matches.map(match => ({
          nodeId: match.endpoint?.nodeId || null, pin: match.endpoint?.pin || null, range: match.requested, sourceRange: match.source
        })), partial: resolved.partial, ...(resolved.recordBudget && { recordBudget: resolved.recordBudget }) };
      const whole = netTopology.resolveSignalRange?.(range.signalId);
      const wholeSignal = whole && Math.min(whole.left, whole.right) === Math.min(range.left, range.right) &&
        Math.max(whole.left, whole.right) === Math.max(range.left, range.right);
      for (const key of new Set([record.point, text, ...(wholeSignal ? [range.signalId] : [])])) {
        if (key && (!netTiming[key] || isPreferredTimingRecord(record, netTiming[key]))) netTiming[key] = netEntry;
      }
      return { occurrenceKey: occurrenceKey || "", targetKind: "net" };
    }
  }
  for (const { text: candidate, occurrenceKey } of candidates) {
    const lookupKey = netTopology.knownNets.has(candidate)
      ? candidate
      : (/\\+\//.test(candidate) && netTopology.knownNets.has(unescapeSlashes(candidate))
        ? unescapeSlashes(candidate)
        : null);
    if (!lookupKey) continue;
    const canonicalNet = netTopology.knownNets.get(lookupKey);
    const rootNormNet = netTopology.resolveRootNet(lookupKey);
    const rootCanonicalNet = netTopology.knownNets.get(rootNormNet) || canonicalNet;
    const conflicts = netTopology.ambiguousDrivers.get(rootNormNet) || netTopology.ambiguousDrivers.get(lookupKey);
    if (conflicts) {
      const affected = Array.from(conflicts).sort().slice(0, TIMING_SAMPLE_LIMIT)
        .map((id) => ({ node: netTopology.nodeById.get(id) }));
      diagnostics.unresolvedGroup("multiple-net-drivers",
        { firstRecord: record, recordCount: 1, fullPath: canonicalNet }, affected);
      return { occurrenceKey: occurrenceKey || "", targetKind: "net" };
    }
    const incomplete = netTopology.incompleteNets?.has(canonicalNet) || netTopology.incompleteNets?.has(rootCanonicalNet);
    if (incomplete) diagnostics.unresolvedGroup("partial-signal-range",
      { firstRecord: record, recordCount: 1, fullPath: canonicalNet }, []);
    const driver = incomplete ? null : netTopology.directDriversByNet.get(rootNormNet) || netTopology.directDriversByNet.get(lookupKey) || null;

    const netEntry = {
      unit,
      net: canonicalNet,
      point: record.point,
      rootNet: incomplete ? canonicalNet : rootCanonicalNet,
      ...(incomplete && { partial: true, recordBudget: netTopology.recordBudget }),
      at: record.at,
      rt: record.rt,
      slack: record.slack,
      slackDerived: Boolean(record.slackDerived),
      delay: record.delay ?? null,
      slew: record.slew ?? null,
      edge: record.edge ?? null,
      driverNodeId: driver?.nodeId || null,
      driverPin: driver?.pin || null
    };
    for (const key of incomplete ? [canonicalNet, lookupKey] : [canonicalNet, lookupKey, rootCanonicalNet, rootNormNet]) {
      if (key && (!netTiming[key] || isPreferredTimingRecord(record, netTiming[key]))) netTiming[key] = netEntry;
    }

    if (driver) {
      if (driver.nodeKind === "input") {
        const existing = portTimingByNodeId.get(driver.nodeId);
        if (!existing || (existing.sourceKind !== "port" && isPreferredTimingRecord(record, existing))) {
          portTimingByNodeId.set(driver.nodeId, { ...record, sourceKind: "net", sourceNet: canonicalNet });
        }
      } else if (driver.nodeKind === "cell" && driver.pin) {
        const cellNodeId = driver.nodeId;
        addDriverCellPinTiming(cellPinGroups, cellNodeId, driver.pin, record, canonicalNet);
      }
    }
    return { occurrenceKey: occurrenceKey || "", targetKind: "net" };
  }
  return null;
}

function addDriverCellPinTiming(cellPinGroups, cellNodeId, rawPinName, record, sourceNet) {
  const pinName = normalizePinName(rawPinName);
  const key = `__node_id__:${cellNodeId}`;
  if (!cellPinGroups.has(key)) {
    cellPinGroups.set(key, {
      directNodeId: cellNodeId,
      firstRecord: record,
      recordCount: 0,
      fullPath: sourceNet,
      pins: Object.create(null),
      pinPoints: Object.create(null)
    });
  }
  const group = cellPinGroups.get(key);
  group.recordCount++;
  const existing = group.pins[pinName];
  if (existing?.sourceKind === "pin") return;
  if (existing && !isPreferredTimingRecord(record, existing, group.pinPoints[pinName])) {
    return;
  }
  group.pinPoints[pinName] = record.point || "";
  group.pins[pinName] = {
    pin: pinName,
    at: record.at,
    rt: record.rt,
    slack: record.slack,
    slackDerived: Boolean(record.slackDerived),
    delay: record.delay ?? null,
    slew: record.slew ?? null,
    edge: record.edge ?? null,
    sourceKind: "net",
    sourceNet
  };
}
