import {
  getNodeInstance,
  unescapeSlashes,
  normalizePinName,
  normalizeHierarchicalName,
  prepareTimingPoint,
  findLastUnescapedSlash
} from "./timing_names.js";
import { summarizePins } from "./timing_badges.js";
import { TIMING_SAMPLE_LIMIT } from "./timing_diagnostics.js";
import { isPreferredTimingRecord } from "./timing_records.js";

export function buildCellIndex(nodes) {
  const items = [];
  const byInstance = new Map();
  const byNodeId = new Map();
  const instanceSet = new Set();
  let maxInstanceLength = 0;

  for (const node of nodes) {
    if (node.kind !== "cell" || node.operatorInfo?.origin === "expression") continue;
    const rawInstance = getNodeInstance(node);
    const instance = unescapeSlashes(normalizeHierarchicalName(rawInstance));
    if (!instance) continue;

    const pinSet = new Set();
    for (const pin of node.ref?.pins || []) {
      if (pin.pin) pinSet.add(normalizePinName(pin.pin));
      if (pin.pinDisplayName) pinSet.add(normalizePinName(pin.pinDisplayName));
    }
    for (const port of node.ports || []) {
      if (port.pin) pinSet.add(normalizePinName(port.pin));
    }
    for (const endpoint of node.pinEndpoints || []) {
      if (endpoint.pin) pinSet.add(normalizePinName(endpoint.pin));
    }
    for (const key of Object.keys(node.pinDirections || {})) {
      pinSet.add(normalizePinName(key));
    }

    const item = { node, instance, pinSet };
    items.push(item);
    byNodeId.set(node.id, item);
    instanceSet.add(instance);
    maxInstanceLength = Math.max(maxInstanceLength, instance.length);
    if (!byInstance.has(instance)) {
      byInstance.set(instance, []);
    }
    byInstance.get(instance).push(item);
  }

  return { items, byInstance, byNodeId, instanceSet, maxInstanceLength };
}

export function buildPortIndex(nodes) {
  const byName = new Map();
  const rangedBusPorts = new Map();
  const canonicalNames = new Set(nodes.filter(node => ["input", "output"].includes(node.kind))
    .flatMap(node => [node.ref?.name, node.ref?.parentName]).filter(Boolean));
  const addPortName = (rawName, node, targetMap = byName) => {
    for (const name of new Set([String(rawName || "").trim(), normalizeHierarchicalName(rawName)])) {
      if (!name || canonicalNames.has(name) && name !== node.ref?.name && name !== node.ref?.parentName) continue;
      if (!targetMap.has(name)) targetMap.set(name, new Set());
      targetMap.get(name).add(node);
    }
  };
  for (const node of nodes) {
    if (node.kind !== "input" && node.kind !== "output") continue;
    for (const rawName of [node.ref?.name, node.ref?.displayName, node.label]) {
      if (rawName) addPortName(rawName, node, byName);
    }
    if (node.ref?.parentName) addPortName(node.ref.parentName, node, byName);
    const range = node.ref?.range;
    if (
      range &&
      Number.isInteger(range.msb) &&
      Number.isInteger(range.lsb) &&
      node.ref?.name
    ) {
      if (range.msb === range.lsb && !String(node.ref.name).includes("[")) {
        addPortName(`${node.ref.name}[${range.msb}]`, node, byName);
      }
      const rangeNames = node.ref.parentName ? [node.ref.parentName]
        : [node.ref.name, node.ref.displayName, node.label];
      for (const rawName of rangeNames) if (rawName) addPortName(rawName, node, rangedBusPorts);
    }
  }
  for (const index of [byName, rangedBusPorts]) for (const [name, values] of index) index.set(name, [...values]);
  return { byName, rangedBusPorts };
}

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

export function getPointCandidates(rawPoint, moduleMatcher, stripPrefixes = [], allowModulePattern = true, allowPortPrefix = true,
  point = prepareTimingPoint(rawPoint)) {
  const { normalized: normPoint, written: writtenPoint } = point;
  if (!normPoint) return [];
  const candidates = [];
  const candidateMap = new Map();
  const addCandidate = (value, occurrenceKey = "") => {
    if (!value) return;
    if (!candidateMap.has(value)) {
      const entry = { text: value, occurrenceKey };
      candidateMap.set(value, entry);
      candidates.push(entry);
    } else if (occurrenceKey && !candidateMap.get(value).occurrenceKey) {
      candidateMap.get(value).occurrenceKey = occurrenceKey;
    }
  };

  for (const { prefix, occurrenceKey } of stripPrefixes) {
    if (writtenPoint !== normPoint && writtenPoint.startsWith(`${prefix}/`)) {
      addCandidate(writtenPoint.slice(prefix.length + 1), occurrenceKey);
    }
    addCandidate(normPoint.slice(prefix.length + 1), occurrenceKey);
  }

  const normModule = moduleMatcher?.normModule || "";
  if (normModule && (allowModulePattern || allowPortPrefix)) {
    const matched = moduleMatcher.match(normPoint);
    const exactModulePrefix = allowModulePattern && normPoint.startsWith(`${normModule}/`);
    if (!stripPrefixes.length && !exactModulePrefix && (allowModulePattern || allowPortPrefix)) {
      candidates.moduleNameIssue = matched.limited ? "module-name-budget" : matched.ambiguous ? "ambiguous-module-name" : null;
    }
    if (allowModulePattern) {
      if (exactModulePrefix) {
        if (writtenPoint.startsWith(`${normModule}/`)) addCandidate(writtenPoint.slice(normModule.length + 1), "");
        addCandidate(normPoint.slice(normModule.length + 1), "");
      }
      if (!matched.ambiguous && !matched.limited) for (const candidate of matched.module) addCandidate(candidate, "");
    }
    if (allowPortPrefix) {
      if (!matched.ambiguous && !matched.limited) for (const candidate of matched.port) addCandidate(candidate, "");
    }
  }

  if (writtenPoint !== normPoint) addCandidate(writtenPoint, "");
  addCandidate(normPoint, "");
  return candidates;
}

export function getExactTimingPoint(record, cellIndex, portIndex, netTopology, prepared = prepareTimingPoint(record.point)) {
  const { normalized: point, slash: split } = prepared;
  const names = [prepared.written, point, prepared.unescaped];
  for (const kind of record.kind ? [record.kind] : ["pin", "port", "net"]) {
    let matched = false;
    let matchedPoint = point;
    if (kind === "pin" && split > 0) {
      const instance = point.slice(0, split);
      const cells = cellIndex.byInstance.get(instance) || cellIndex.byInstance.get(unescapeSlashes(instance));
      matched = cells?.length === 1 && cells[0].pinSet.has(normalizePinName(point.slice(split + 1)));
    } else if (kind === "port") matched = (matchedPoint = names.find(name => portIndex.byName.has(name)));
    else if (kind === "net") matched = (matchedPoint = names.find(name => netTopology.knownNets.has(name)));
    if (matched) return { kind, candidate: { text: matchedPoint, occurrenceKey: "", exactOnly: true } };
  }
  return null;
}

// Rejected rows have no verified owner. Look up the longest instance-name
// suffix only to show same-name evidence, never to bind a timing value.
export function cellsNamedInPoint(point, cellIndex, prepared = prepareTimingPoint(point)) {
  const { normalized: name, slash: split } = prepared;
  if (split < 1) return [];
  const path = unescapeSlashes(name.slice(0, split)).trim();
  const earliest = path.length - cellIndex.maxInstanceLength;
  let start = earliest > 0 ? path.indexOf("/", earliest - 1) + 1 : 0;
  if (earliest > 0 && start === 0) return [];
  while (start < path.length) {
    const cells = cellIndex.byInstance.get(path.slice(start));
    if (cells) return cells;
    const next = path.indexOf("/", start);
    if (next < 0) break;
    start = next + 1;
  }
  return [];
}

export function tryCollectCellPin(record, candidates, cellIndex, cellPinGroups, portIndex = null,
  point = prepareTimingPoint(record.point)) {
  for (const attempt of candidates) {
    const { text: candidate, occurrenceKey } = attempt;
    const isNormalized = candidate === point.normalized;
    const slashIndex = isNormalized ? point.slash : findLastUnescapedSlash(candidate);
    if (slashIndex <= 0 || slashIndex === candidate.length - 1) continue;

    const instPath = isNormalized ? point.path : candidate.slice(0, slashIndex).trim();
    const rawPin = candidate.slice(slashIndex + 1).trim();
    const pinName = normalizePinName(rawPin);
    if (!instPath || !pinName) continue;

    const normalized = normalizeHierarchicalName(instPath);
    const unescaped = unescapeSlashes(normalized);
    const matchedCells = findLongestSuffixCells(normalized, unescaped, cellIndex, attempt);
    if (matchedCells.length === 0) continue;
    if (attempt.exactOnly && (matchedCells.length !== 1 || !matchedCells[0].pinSet.has(pinName))) continue;

    // If the unsplit candidate is an exact port name in the module, and the matched cell
    // explicitly defines pins that do NOT include pinName, let Port resolution win.
    const unescapedCandidate = isNormalized ? point.unescaped : unescapeSlashes(candidate);
    if (
      (portIndex?.byName?.has(candidate) || portIndex?.byName?.has(unescapedCandidate)) &&
      matchedCells.every((item) => item.pinSet.size > 0 && !item.pinSet.has(pinName))
    ) {
      continue;
    }

    const fullPath = point.path && point.path !== instPath ? unescapeSlashes(normalizeHierarchicalName(point.path)) : unescaped;
    addPinToGroup(cellPinGroups, unescaped, fullPath, pinName, record);
    return { occurrenceKey: occurrenceKey || "" };
  }
  return null;
}

function findChildBoundaryAncestor(prefixPath, { instanceSet, maxInstanceLength }) {
  if (!instanceSet.size || !prefixPath) return null;
  // Preserve leftmost, shortest boundary precedence, including instances
  // whose canonical name contains a slash.
  for (let start = 0; start < prefixPath.length;) {
    const next = prefixPath.indexOf("/", start);
    if (next !== start) {
      for (let end = next; ; end = prefixPath.indexOf("/", end + 1)) {
        const stop = end < 0 ? prefixPath.length : end;
        if (stop - start > maxInstanceLength) break;
        const current = prefixPath.slice(start, stop);
        if (instanceSet.has(current)) return current;
        if (end < 0) break;
      }
    }
    if (next < 0) break;
    start = next + 1;
  }
  return null;
}

function findLongestSuffixCells(normInstPath, unescapedInstPath, cellIndex, attempt = null) {
  if (!normInstPath) return [];

  const exactRaw = cellIndex.byInstance.get(normInstPath);
  if (exactRaw && exactRaw.length > 0) return exactRaw;

  if (unescapedInstPath !== normInstPath) {
    const exactUnescaped = cellIndex.byInstance.get(unescapedInstPath);
    if (exactUnescaped && exactUnescaped.length > 0) return exactUnescaped;
  }
  if (attempt?.exactOnly) return [];

  const earliest = Math.max(0, unescapedInstPath.length - cellIndex.maxInstanceLength - 1);
  let slashIndex = unescapedInstPath.indexOf("/", earliest);
  while (slashIndex >= 0) {
    const suffixInstance = unescapedInstPath.slice(slashIndex + 1);
    if (suffixInstance) {
      const matches = cellIndex.byInstance.get(suffixInstance);
      if (matches?.length) {
        const boundary = findChildBoundaryAncestor(unescapedInstPath.slice(0, slashIndex), cellIndex);
        if (!boundary) return matches;
        if (attempt && !attempt.childBoundary) attempt.childBoundary = boundary;
        // Every shorter suffix would still cross this child.
        break;
      }
    }
    slashIndex = unescapedInstPath.indexOf("/", slashIndex + 1);
  }

  return [];
}

function addPinToGroup(cellPinGroups, normMatchPath, normFullPath, pinName, record) {
  // Occurrences are checked before publishing any groups. Within a single
  // occurrence, both module-local and rooted points use the same pin group.
  const groupKey = "pin:" + normMatchPath;
  if (!cellPinGroups.has(groupKey)) {
    cellPinGroups.set(groupKey, {
      matchPath: normMatchPath,
      recordCount: 0,
      firstRecord: record,
      fullPath: normFullPath || normMatchPath,
      pins: Object.create(null),
      pinPoints: Object.create(null)
    });
  }
  const group = cellPinGroups.get(groupKey);
  group.recordCount++;
  const existing = group.pins[pinName];
  if (existing && !isPreferredTimingRecord(record, existing, group.pinPoints[pinName])) return;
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
    sourceKind: "pin",
    sourceNet: null
  };
}

function matchRangedBusPorts(baseName, bitIndex, rangedBusPorts, rightIndex = bitIndex) {
  if (!rangedBusPorts || !Number.isSafeInteger(bitIndex) || !Number.isSafeInteger(rightIndex)) return null;
  const list = rangedBusPorts.get(baseName);
  if (!list || list.length === 0) return null;
  const selectedLow = Math.min(bitIndex, rightIndex), selectedHigh = Math.max(bitIndex, rightIndex);
  const matching = list.filter((node) => {
    const range = node.ref?.range;
    if (!range) return false;
    const low = Math.min(range.msb, range.lsb);
    const high = Math.max(range.msb, range.lsb);
    if (selectedLow < low || selectedHigh > high) return false;
    return !node.ref.parentName || node.ref.bitIndex >= selectedLow && node.ref.bitIndex <= selectedHigh;
  });
  return matching.length > 0 ? matching : null;
}

function resolveMatchingPortNodes(candidate, portIndex) {
  const { byName, rangedBusPorts } = portIndex;
  const portLookupCandidates = [candidate];
  if (/\\+\//.test(candidate)) {
    portLookupCandidates.push(unescapeSlashes(candidate));
  }

  for (const item of portLookupCandidates) {
    const direct = byName.get(item);
    if (direct && direct.length > 0) return direct;

    const bracketMatch = item.match(/^(.+)\[(-?\d+)(?::(-?\d+))?\]$/);
    if (bracketMatch) {
      const ranged = matchRangedBusPorts(bracketMatch[1], Number(bracketMatch[2]), rangedBusPorts,
        Number(bracketMatch[3] ?? bracketMatch[2]));
      if (ranged) return ranged;
    }

    const doubleMatch = item.match(/^(.+)__(\d+)$/);
    if (doubleMatch) {
      const [, base, index] = doubleMatch;
      const portCandidates = [`${base}[${index}]`, `${base}_[${index}]`];
      if (index === "0") portCandidates.push(base);
      for (const key of portCandidates) {
        const nodes = byName.get(key);
        if (nodes && nodes.length > 0) return nodes;
      }
      const ranged = matchRangedBusPorts(base, Number(index), rangedBusPorts);
      if (ranged) return ranged;
    }

    const singleMatch = item.match(/^(.+)_(\d+)$/);
    if (singleMatch) {
      const [, base, index] = singleMatch;
      const nodes = byName.get(`${base}[${index}]`);
      if (nodes && nodes.length > 0) return nodes;
      const ranged = matchRangedBusPorts(base, Number(index), rangedBusPorts);
      if (ranged) return ranged;
    }
  }

  return null;
}

export function tryAnnotatePort(record, candidates, portIndex, portTimingByNodeId, point = prepareTimingPoint(record.point)) {
  // An escaped scalar may coexist with a vector bit that has the same
  // normalized spelling. Preserve the proven exact identity before aliases.
  const exact = [point.written, point.normalized, point.unescaped]
    .find(point => portIndex.byName.has(point));
  const attempts = exact ? [{ text: exact, occurrenceKey: "" }] : candidates;
  for (const { text: candidate, occurrenceKey } of attempts) {
    const portNodes = resolveMatchingPortNodes(candidate, portIndex);
    if (!portNodes || portNodes.length === 0) continue;
    for (const portNode of portNodes) {
      const existing = portTimingByNodeId.get(portNode.id);
      if (existing?.sourceKind === "port" && !isPreferredTimingRecord(record, existing)) continue;
      portTimingByNodeId.set(portNode.id, {
        ...record,
        sourceKind: "port",
        sourceNet: null
      });
    }
    return { occurrenceKey: occurrenceKey || "", targetKind: "port" };
  }
  return null;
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

export function resolveCellTimingMatches(cellPinGroups, cellIndex, unit, stage, diagnostics) {
  const groupsByNodeId = new Map();
  const directGroupsByNodeId = new Map();

  for (const group of cellPinGroups.values()) {
    if (group.directNodeId) {
      directGroupsByNodeId.set(group.directNodeId, group);
      continue;
    }
    const normalized = normalizeHierarchicalName(group.matchPath);
    const longest = findLongestSuffixCells(normalized, unescapeSlashes(normalized), cellIndex);
    if (longest.length !== 1) {
      diagnostics.unresolvedGroup("non-unique-cell-target", group, longest);
      if (longest.length > 1) {
        diagnostics.ambiguous(group.fullPath, longest.slice(0, TIMING_SAMPLE_LIMIT).map(({ node }) => node.id));
      }
      continue;
    }
    const matchedCell = longest[0];
    const nodeId = matchedCell.node.id;
    if (!groupsByNodeId.has(nodeId)) {
      groupsByNodeId.set(nodeId, []);
    }
    groupsByNodeId.get(nodeId).push({
      cell: matchedCell.node,
      instance: matchedCell.instance,
      group
    });
  }

  const matchedGroupByNodeId = new Map();
  const ambiguousNodeIds = new Set();

  for (const [nodeId, entries] of groupsByNodeId.entries()) {
    let selectedEntry = null;
    if (entries.length === 1) {
      selectedEntry = entries[0];
    } else {
      const exactEntries = entries.filter(
        ({ instance, group }) => group.matchPath === instance
      );
      if (exactEntries.length === 1) {
        selectedEntry = exactEntries[0];
        for (const entry of entries) {
          if (entry !== selectedEntry) diagnostics.unresolvedGroup("shadowed-by-exact-path", entry.group, [{ node: entry.cell }]);
        }
      } else {
        ambiguousNodeIds.add(nodeId);
        diagnostics.ambiguous(entries[0].instance, entries.slice(0, TIMING_SAMPLE_LIMIT).map(({ group }) => group.fullPath));
        for (const entry of entries) diagnostics.unresolvedGroup("ambiguous-cell-path", entry.group, [{ node: entry.cell }]);
        continue;
      }
    }
    matchedGroupByNodeId.set(nodeId, {
      cell: selectedEntry.cell,
      fullPath: selectedEntry.group.fullPath,
      pins: Object.assign(Object.create(null), selectedEntry.group.pins)
    });
  }

  for (const [nodeId, directGroup] of directGroupsByNodeId.entries()) {
    const cellEntry = cellIndex.byNodeId.get(nodeId);
    if (ambiguousNodeIds.has(nodeId)) {
      diagnostics.unresolvedGroup("ambiguous-cell-path", directGroup, cellEntry ? [cellEntry] : []);
      continue;
    }
    if (!cellEntry) continue;
    if (!matchedGroupByNodeId.has(nodeId)) {
      matchedGroupByNodeId.set(nodeId, {
        cell: cellEntry.node,
        fullPath: getNodeInstance(cellEntry.node),
        pins: Object.assign(Object.create(null), directGroup.pins)
      });
    } else {
      const existing = matchedGroupByNodeId.get(nodeId);
      for (const [pinName, pinData] of Object.entries(directGroup.pins)) {
        if (!Object.hasOwn(existing.pins, pinName)) {
          existing.pins[pinName] = pinData;
        }
      }
    }
  }

  const result = new Map();
  for (const [nodeId, entry] of matchedGroupByNodeId.entries()) {
    const summary = summarizePins(entry.pins);
    result.set(nodeId, {
      instance: getNodeInstance(entry.cell),
      fullPath: entry.fullPath,
      unit,
      stage,
      pins: { ...entry.pins },
      ...summary
    });
  }
  return result;
}
