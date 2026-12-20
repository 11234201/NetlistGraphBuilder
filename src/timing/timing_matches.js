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

export { getPointCandidates } from "./timing_module_matcher.js";
export { buildNetSourceIndex, resolveSignalTimingDrivers, tryAnnotateNet } from "./timing_net_matches.js";

export function buildCellIndex(nodes, moduleLibrary = []) {
  const modules = new Map(moduleLibrary.map(mod => [mod?.name, mod]));
  const interfaces = new Map();
  function declaredPins(node) {
    if (!node.referencedModuleName || node.ref?.blackbox || node.providerObjectRef || node.ref?.providerObjectRef) return null;
    const mod = modules.get(node.referencedModuleName);
    if (!mod || mod.providerBinding || !mod.ports?.length || mod.diagnostics?.length) return null;
    if (!interfaces.has(mod)) {
      const complete = mod.ports.every(port => port.name && ["input", "output", "inout"].includes(port.direction));
      const pins = complete && new Map(mod.ports.map(port => [normalizePinName(port.name), port.range]));
      interfaces.set(mod, pins && pins.size === mod.ports.length ? pins : null);
    }
    return interfaces.get(mod);
  }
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

    const item = { node, instance, pinSet, declared: declaredPins(node) };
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

function acceptsDeclaredPin(declared, pinName) {
  if (declared.has(pinName)) return true;
  const lane = /\[(-?\d+)(?::(-?\d+))?\]$/.exec(pinName);
  if (!lane) return false;
  const base = pinName.slice(0, lane.index);
  if (!declared.has(base)) return false;
  // Only reject proven range conflicts. Parameter-dependent declarations
  // may have different bounds in each instance.
  const range = declared.get(base);
  if (!Number.isSafeInteger(range?.msb) || !Number.isSafeInteger(range?.lsb)) return true;
  const lo = Math.min(range.msb, range.lsb), hi = Math.max(range.msb, range.lsb);
  const contains = bit => lo <= bit && bit <= hi;
  return contains(Number(lane[1])) && (!lane[2] || contains(Number(lane[2])));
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
    const owner = matchedCells.length === 1 && matchedCells[0];
    // Include declared but disconnected ports in the interface.
    if (owner?.declared && !acceptsDeclaredPin(owner.declared, pinName)) {
      candidates.undeclaredPin ??= { nodeId: owner.node.id, moduleName: owner.node.referencedModuleName };
      continue;
    }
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
  if (record.kind === "port") {
    group.portFallback ??= { first: record, count: 0 };
    group.portFallback.count++;
  }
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
    // Record the compatibility match only once the cell is unambiguous.
    const fallback = selectedEntry.group.portFallback;
    if (fallback) diagnostics.kindFallback(fallback.first, "pin", fallback.count);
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
