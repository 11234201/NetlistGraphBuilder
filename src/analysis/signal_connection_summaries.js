// Project only proven continuous mappings. The original inspection rows remain
// available to callers and the expanded rows point to their exact bit slots.
export function summarizeSignalConnections(result, rows, readNode, createNetTarget, createNodeTarget) {
  const { left, right } = result.range;
  if (left === right || result.partial || !result.drivers.segments.every(segment => segment.driverCount === 1)) return null;

  const step = left < right ? 1 : -1;
  const groups = new Map(), replacement = new Map(), hidden = new Set(), pinsByNode = new Map();
  for (const [direction, offset, matches] of [
    ["output", 0, result.drivers.matches], ["input", result.drivers.matches.length, result.loads.matches]
  ]) {
    for (const [index, match] of matches.entries()) {
      const { endpoint } = match;
      const node = readNode(endpoint?.nodeId);
      if (!node || !endpoint.rawPin) continue;
      const isPort = node.kind === "input" || node.kind === "output";
      if (!isPort && node.kind !== "cell") continue;
      const root = isPort ? node.ref?.parentName || node.ref?.name : node.id;
      if (!root) continue;
      const key = JSON.stringify([direction, node.kind, node.ref?.occurrencePath, root, endpoint.rawPin]);
      if (!groups.has(key)) groups.set(key, { node, isPort, rawPin: endpoint.rawPin, records: [] });
      groups.get(key).records.push({ row: offset + index, match });
    }
  }
  for (const group of groups.values()) {
    const mapping = proveMapping(group, step, readNode);
    if (!mapping) continue;
    const first = mapping[0], last = mapping.at(-1), [record, ...rest] = group.records;
    const selected = createNetTarget({ left: first.requested.left, right: last.requested.right });
    const connected = describeRange(group, first.position.left, last.position.right, pinsByNode);
    if (!connected) continue;
    const bitDetails = mapping.map(({ projection, requested, sourceRow }) => {
      const netTarget = createNetTarget(requested);
      const peer = createNodeTarget(readNode(projection.nodeId), projection.pin, netTarget.signalRange);
      return { net: netTarget.label, netTarget, peers: peer.label, peerTargets: [peer],
        rawPin: projection.rawPin, sourceRow, requestedRange: requested, sourceRange: projection.source };
    });
    const { pin, direction, selectedRange } = rows[record.row];
    replacement.set(record.row, { pin, direction, rawPin: group.rawPin, selectedRange,
      net: selected.label, netTarget: selected, peers: connected,
      peerTargets: group.isPort ? [] : [{ kind: "node", id: group.node.id, label: connected,
        terminalId: group.rawPin, signalRange: selected.signalRange }],
      requestedRange: { left: first.requested.left, right: last.requested.right },
      sourceRange: { left: first.position.left, right: last.position.right },
      proof: { kind: "continuous" }, sourceRows: group.records.map(item => item.row), bitDetails });
    for (const { row } of rest) hidden.add(row);
  }
  return replacement.size ? rows.flatMap((row, index) => hidden.has(index) ? [] : [replacement.get(index) || row]) : null;
}

function proveMapping({ records, isPort }, step, readNode) {
  const mapping = [];
  for (const { match, row: sourceRow } of records) {
    if (match.proof?.kind !== "exact-slot" || !match.projections.length) return null;
    for (const projection of match.projections) {
      const node = readNode(projection.nodeId);
      if (!node || projection.nodeId !== match.endpoint.nodeId || projection.rawPin !== match.endpoint.rawPin) return null;
      const { requested, source } = projection;
      const position = isPort ? portPosition(node, source) : source;
      if (!position || width(requested) !== width(position) ||
          step * (requested.right - requested.left) < 0) return null;
      mapping.push({ requested, position, projection, sourceRow });
    }
  }
  if (mapping.length < 2) return null;
  mapping.sort((a, b) => step * (a.requested.left - b.requested.left));
  const [first, second] = mapping;
  const pinStep = second.position.left - first.position.right;
  if (Math.abs(pinStep) !== 1) return null;
  for (const [index, current] of mapping.entries()) {
    if (pinStep * (current.position.right - current.position.left) < 0) return null;
    if (!index) continue;
    const previous = mapping[index - 1];
    if (current.requested.left - previous.requested.right !== step ||
        current.position.left - previous.position.right !== pinStep) return null;
  }
  return mapping;
}

function portPosition(node, source) {
  const { bitIndex, range } = node.ref || {};
  if (Number.isSafeInteger(bitIndex)) return { left: bitIndex, right: bitIndex };
  if (!range?.width || source.left < 0 || source.right < 0 || Math.max(source.left, source.right) >= range.width) return null;
  const step = range.msb <= range.lsb ? 1 : -1;
  return { left: range.msb + step * source.left, right: range.msb + step * source.right };
}

function describeRange({ node, isPort, rawPin }, left, right, pinsByNode) {
  if (isPort) {
    const root = node.ref.rootDisplayName || node.ref.parentName || node.ref.displayName || node.ref.name;
    return rangeLabel(root, formatConnectionRange(left, right));
  }
  if (!pinsByNode.has(node.id)) pinsByNode.set(node.id, indexCellPins(node));
  const pin = pinsByNode.get(node.id).get(rawPin);
  const laneCount = pin?.laneCount || pin?.descriptor?.actualWidth;
  if (!Number.isSafeInteger(laneCount) || Math.min(left, right) < 0 || Math.max(left, right) >= laneCount) return null;
  const formal = pin?.descriptor?.formalRange?.width === laneCount ? pin.descriptor.formalRange : null;
  const first = formal?.msb ?? laneCount - 1;
  const step = formal?.msb < formal?.lsb ? 1 : -1;
  const symbol = node.operatorInfo?.origin === "expression" ? node.operatorInfo.symbol : null;
  const instance = symbol ? `${node.label} (${symbol})` : node.label;
  const bits = formatConnectionRange(first + step * left, first + step * right);
  const pinName = pin?.name || rawPin;
  return instance + "." + rangeLabel(pinName, bits);
}

function indexCellPins(node) {
  const pins = new Map((node.ref?.pins || []).map(pin => [pin.pin, { name: pin.pinDisplayName, laneCount: 0 }]));
  for (const descriptor of node.portDescriptors || []) {
    const pin = pins.get(descriptor.rawPin);
    if (pin) pin.descriptor ??= descriptor;
  }
  for (const lane of node.pinEndpoints || []) {
    const pin = pins.get(lane.rawPin);
    if (pin) pin.laneCount++;
  }
  return pins;
}

function width({ left, right }) {
  return Math.abs(right - left) + 1;
}

export function createRangeTarget(signalId, root, range) {
  const bits = formatConnectionRange(range.left, range.right);
  return { kind: "net", name: signalId + bits, label: rangeLabel(root, bits), signalRange: { signalId, ...range } };
}

export function rangeLabel(name, bits) {
  return name + (name.startsWith("\\") ? " " : "") + bits;
}

export function formatConnectionRange(left, right) {
  return left === right ? `[${left}]` : `[${left}:${right}]`;
}
