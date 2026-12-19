import { getNetGroupKey } from "../../layout/layoutTopology.js";
import { connectionKey } from "../../netlist/connection_key.js";
import { getConnectionSourceReferences, getPinConnectionStructure } from "../../netlist/connection_resolver.js";
import { createSignalIntervalIndex } from "../../netlist/signal_interval_index.js";
import { createSplitLoadReader, planSplitGaps } from "./netlist_split_slots.js";
import { busRange, createInputSpanReader, createResultSpanReader, sliceBusSpan as sliceSourceSpan } from "./bus_terminal_ranges.js";
import { NETLIST_BUS_PROJECTION_VERSION, MAXIMUM_PROJECTION_BITS, MAXIMUM_LABEL_BITS,
  validWidth, terminalKey, formatBusRange, terminalWidths, terminalDescriptorWidth, formatTapRange, compare } from "./bus_projection_policy.js";

// A physical input pin cannot receive overlapping routes from different
// source-owned trees. Bus projection handles multi-bit joins; this final
// display projection also covers scalar Buses and individual Bits terminals.
export function projectForeignTerminalJoins(graph, fullGraph = graph) {
  const byTerminal = new Map();
  for (const edge of graph.edges) {
    const key = connectionKey(edge.target, edge.targetPin);
    if (!byTerminal.has(key)) byTerminal.set(key, []);
    byTerminal.get(key).push(edge);
  }
  // Only conflicts need a public JSON identifier and deterministic ordering.
  const conflicts = [];
  for (const incoming of byTerminal.values()) {
    if (incoming.length < 2 || new Set(incoming.map(getNetGroupKey)).size < 2) continue;
    const { target, targetPin } = incoming[0];
    conflicts.push([terminalKey(target, targetPin), incoming]);
  }
  conflicts.sort(([a], [b]) => compare(a, b));
  if (!conflicts.length) return graph;

  const byNode = new Map(graph.nodes.map(node => [node.id, node]));
  const readInput = createInputSpanReader(fullGraph);
  const resolveTrunkNet = createBusTrunkNameResolver(fullGraph, graph);
  const changes = new Map(), joins = [], trunks = [];
  const displayEdgeIds = Object.fromEntries(Object.entries(graph.busProjection?.displayEdgeIds || {})
    .map(([id, ids]) => [id, [...ids]]));
  for (const [key, incoming] of conflicts) {
    const [nodeId, pin] = JSON.parse(key), target = byNode.get(nodeId);
    const id = `bus-join:${key}`, trunkId = `${id}:trunk`;
    const sorted = [...incoming].sort((a, b) => compare(a.source, b.source) ||
      compare(a.sourcePin, b.sourcePin) || compare(a.routingNet ?? a.net, b.routingNet ?? b.net) ||
      compare(a.net, b.net) || compare(a.targetSequencePosition ?? 0, b.targetSequencePosition ?? 0) ||
      compare(a.id, b.id));
    const branchWidth = edge => validWidth(edge.busWidth) || validWidth(edge.signalSpan?.width) || 1;
    const endpointWidth = target?.pinEndpoints?.find(endpoint => endpoint.pin === pin)?.width;
    const portWidth = target?.portDescriptors?.find(port => port.pin === pin)?.busWidth;
    const widths = sorted.map(branchWidth);
    const width = validWidth(endpointWidth) || validWidth(portWidth) || widths.reduce((largest, current) => Math.max(largest, current), 1);
    const primary = readInput(target, pin, width, null);
    const commonNet = resolveTrunkNet(trunkId);
    const taps = sorted.map((edge, index) => {
      const branchPin = String(index + 1);
      changes.set(edge, { ...edge, target: id, targetPin: branchPin });
      for (const logicalId of edge.logicalEdgeIds || [edge.id]) {
        const mapped = Object.hasOwn(displayEdgeIds, logicalId) ? displayEdgeIds[logicalId] : [edge.id];
        displayEdgeIds[logicalId] = [...new Set([...mapped, trunkId])].sort(compare);
      }
      return { pin: branchPin, net: edge.net, signalLabel: edge.connectionLabel || edge.label || edge.net,
        rangeLabel: formatTapRange(edge.signalSpan) };
    });
    const occurrencePath = target?.ref?.occurrencePath;
    joins.push({ id, kind: "wiring", gateKind: "join", title: "Join", label: "Join", busWidth: width,
      portDescriptors: [...taps.map((tap, index) => ({ pin: tap.pin, direction: "input", side: "left", busWidth: widths[index] })),
        { pin: "out", direction: "output", side: "right", busWidth: width }],
      busAdapter: { nodeId, pin, commonPin: "out", commonNet, taps },
      ref: { name: id, displayName: "Join", ...(occurrencePath?.length ? { occurrencePath } : {}) } });
    trunks.push({ id: trunkId, source: id, sourcePin: "out", target: nodeId, targetPin: pin,
      net: commonNet, syntheticNet: true, label: primary ? formatBusRange(primary) : `${width} bit`, busWidth: width,
      ...(primary && { logicalSignalRange: busRange(primary) }),
      logicalEdgeIds: [...new Set(sorted.flatMap(edge => edge.logicalEdgeIds || [edge.id]))].sort(compare),
      busAdapterNodeId: id });
  }
  return { ...graph, nodes: [...graph.nodes, ...joins], edges: [...graph.edges.map(edge => changes.get(edge) || edge), ...trunks],
    busProjection: { ...graph.busProjection, version: NETLIST_BUS_PROJECTION_VERSION,
      displayNodeIds: graph.busProjection?.displayNodeIds || {}, displayEdgeIds } };
}

export function addTerminalAdapters(nodes, edges, nodesByDisplayId, fullGraph, { focused, unroutedNets, remainingSplitBits }) {
  const originalEdgeCount = edges.length;
  const readInput = createInputSpanReader(fullGraph);
  let resolveTrunkNet, readOutputSpan, readSplitLoads;
  let omittedSplitAdapters = 0, unverifiedSplits = 0, skippedLabelChecks = 0;
  const skipLabelCheck = () => { skippedLabelChecks++; };
  const inputCandidates = new Set();
  const widths = terminalWidths(nodesByDisplayId, inputCandidates);
  const terminalWidth = (nodeId, pin) => widths.get(nodeId)?.get(pin) || nodesByDisplayId.get(nodeId)?.busWidth || 1;
  const byOutput = new Map();
  for (const edge of edges) {
    const key = adapterKey(edge.source, edge.sourcePin, true);
    if (key !== null) collect(byOutput, key, edge);
  }
  for (const key of [...byOutput.keys()].sort(compare)) {
    const group = byOutput.get(key), list = Array.isArray(group) ? group : [group];
    const [nodeId, pin] = JSON.parse(key);
    const sourceSpan = annotateInputSourceSpans(nodesByDisplayId.get(nodeId), list, fullGraph);
    const width = terminalWidth(nodeId, pin);
    if (width <= 1) continue;
    const portFanout = planWholePortFanout(sourceSpan, width, list);
    if (portFanout) {
      if (portFanout.taps.length) insertAdapter("split", nodeId, pin, width, portFanout.taps, portFanout.carrier, sourceSpan);
      continue;
    }
    // A partial consumer needs a Split even when it is the only load. A
    // complete bus with several consumers keeps its direct fanout.
    if (list.some(edge => (edge.busWidth || 1) < width)) {
      insertAdapter("split", nodeId, pin, width, list, null, sourceSpan);
      continue;
    }
    // Same-terminal whole-width aliases identify one physical departure
    // track even when their logical destinations have different names.
    if (list.length < 2) continue;
    const first = list[0], routingGroup = getNetGroupKey(first);
    const needsRoutingGroup = list.some(edge => getNetGroupKey(edge) !== routingGroup);
    if ((needsRoutingGroup || list.some(edge => edge.net !== first.net)) &&
        list.every(edge => edge.busWidth === width && (edge.sourceSequencePosition ?? 0) === 0)) {
      const routingNet = needsRoutingGroup
        ? (resolveTrunkNet ||= createBusTrunkNameResolver(fullGraph))(`bus-split:${key}:carrier`)
        : first.routingNet ?? first.net;
      const span = readCarrierSpan(nodesByDisplayId.get(nodeId), pin, sourceSpan, 0, width);
      if (span) applyWholePortCarrier(list, { ...makeWholePortCarrier(span, routingNet), sharedAliasCarrier: true });
      else for (const edge of list) Object.assign(edge, { routingNet, sharedAliasCarrier: true });
    }
  }
  byOutput.clear();
  readOutputSpan = readSplitLoads = null;
  // Splits only rewrite sources and append trunks. Group the original
  // targets in their original order, sharing the trunk name reservation.
  const byInput = new Map();
  for (let index = 0; index < originalEdgeCount; index++) {
    const edge = edges[index], key = adapterKey(edge.target, edge.targetPin, false);
    if (key !== null) collect(byInput, key, edge);
  }
  for (const key of [...byInput.keys()].sort(compare)) {
    const list = byInput.get(key);
    const [nodeId, pin] = JSON.parse(key);
    const width = terminalWidth(nodeId, pin);
    if (width > 1 && Array.isArray(list)) insertAdapter("join", nodeId, pin, width, list);
  }
  const diagnostics = [];
  if (omittedSplitAdapters) diagnostics.push({ code: "vector-width-limit", operation: "netlist.bus-projection",
    severity: "warning", partial: true, reason: "bit-detail-budget",
    maximumMaterializedBits: MAXIMUM_PROJECTION_BITS, omittedSplitAdapters });
  if (unverifiedSplits) diagnostics.push({ code: "bus-split-unresolved", operation: "netlist.bus-projection",
    severity: "warning", partial: true, reason: "unverified-source-positions", omittedSplitAdapters: unverifiedSplits });
  if (skippedLabelChecks) diagnostics.push({ code: "bus-label-limit", operation: "netlist.bus-projection",
    severity: "warning", partial: true, reason: "label-scan-budget", maximumLabelBits: MAXIMUM_LABEL_BITS, skippedLabelChecks });
  return { diagnostics, remainingSplitBits, skippedLabelChecks };

  function adapterKey(nodeId, pin, split) {
    // Match terminalKey's JSON normalization, including missing pins.
    let key;
    if (typeof nodeId !== "string" || typeof pin !== "string") {
      key = terminalKey(nodeId, pin);
      [nodeId, pin] = JSON.parse(key);
    }
    // Keep scalar input annotations. Never sample a node width getter
    // per branch: the original terminal order determines its first read.
    const node = nodesByDisplayId.get(nodeId);
    if (split && inputCandidates.has(nodeId) || widths.get(nodeId)?.get(pin) > 1 ||
        node && "busWidth" in node) return key ?? terminalKey(nodeId, pin);
    return null;
  }
  function collect(groups, key, edge) {
    // Projected edges are records, so singletons need no separate array.
    const group = groups.get(key);
    if (!group) groups.set(key, edge);
    else if (Array.isArray(group)) group.push(edge);
    else groups.set(key, [group, edge]);
  }
  function readCarrierSpan(node, pin, inputSourceSpan, position, width) {
    if (!Number.isSafeInteger(position) || position < 0) return null;
    return inputSourceSpan ? sliceSourceSpan(inputSourceSpan, position, width)
      : (readOutputSpan ||= createOutputSpanReader(fullGraph))(node, pin, position, width);
  }
  function insertAdapter(kind, nodeId, pin, width, list, carrier, inputSourceSpan) {
    const split = kind === "split";
    const commonPin = split ? "in" : "out";
    const descriptors = [{ pin: commonPin, direction: split ? "input" : "output", side: split ? "left" : "right", busWidth: width }];
    const taps = [];
    let gaps;
    const position = split ? "sourceSequencePosition" : "targetSequencePosition";
    const sorted = [...list].sort((a, b) => (a[position] ?? 0) - (b[position] ?? 0) ||
      (b.signalSpan?.left ?? 0) - (a.signalSpan?.left ?? 0) || compare(a.id, b.id));
    const sourceNode = nodesByDisplayId.get(nodeId);
    const sourcePort = split && sourceNode?.portDescriptors?.find(port => port.pin === pin);
    const endpoints = split && sourceNode?.pinEndpoints
      ? sourceNode.pinEndpoints.filter(endpoint => endpoint.rawPin === (sourcePort?.rawPin || pin)) : [];
    // Keep the existing wire and route identities. Derive a separate
    // declaration from the complete terminal before considering visible taps.
    const span = carrier?.sourceSignalSpan ?? (split ? splitTrunkSpan(sorted, width) : joinTrunkSpan(sorted, width));
    const primary = split ? readCarrierSpan(sourceNode, pin, inputSourceSpan, 0, width) || span
      : readInput(sourceNode, pin, width, span);
    const labelRange = split && primary ? (start, count) => formatTapRange(sliceSourceSpan(primary, start, count))
      : split ? splitRangeLabeler(sourceNode, sourcePort, endpoints, width, sorted, fullGraph, skipLabelCheck) : null;
    const hasSourcePosition = edge => split && Number.isSafeInteger(edge.sourceSequencePosition) &&
      edge.sourceSequencePosition >= 0 && edge.sourceSequencePosition + (edge.busWidth || 1) <= width;
    const groupByPosition = split && sorted.every(hasSourcePosition);
    const groups = new Map();
    for (const edge of sorted) {
      const key = hasSourcePosition(edge) ? connectionKey(edge.sourceSequencePosition, edge.busWidth || 1) : `edge:${edge.id}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(edge);
    }
    const slots = [...groups.values()].map(branches => ({ position: branches[0].sourceSequencePosition,
      width: branches[0].busWidth || 1, branches }));
    if (groupByPosition) {
      slots.sort((a, b) => a.position - b.position || b.width - a.width || compare(a.branches[0]?.id, b.branches[0]?.id));
      // A direct whole-bus carrier bypasses this slice-only Split. Its other
      // positions are neither unused nor outside the view.
      gaps = planSplitGaps(slots, width, {
        limit: remainingSplitBits, focused, labelRange,
        readLoads() {
          if (carrier) return null;
          readSplitLoads ||= createSplitLoadReader(fullGraph, nodesByDisplayId, unroutedNets);
          const loads = readSplitLoads(sourceNode, endpoints, width);
          if (focused && !loads) unverifiedSplits++;
          return loads;
        }
      });
      if (gaps) {
        remainingSplitBits -= gaps.empty.length + gaps.hidden.length;
        slots.push(...gaps.empty);
        if (gaps.empty.length) slots.sort((a, b) => a.position - b.position);
      } else omittedSplitAdapters++;
    }
    // Keep stale rail dimensions from old Golden / Session overrides off
    // adapters whose visible pin count changed. Real node IDs stay intact.
    const id = `bus-${kind}:${terminalKey(nodeId, pin)}${carrier ? ":taps" : ""}${gaps?.compact ? ":compact" : ""}`;
    for (const slot of slots) {
      const branchPin = String(taps.length + 1);
      const edge = slot.branches[0];
      descriptors.push({ pin: branchPin, direction: split ? "output" : "input", side: split ? "right" : "left", busWidth: slot.width });
      if (!edge) {
        taps.push({ pin: branchPin, net: null, signalLabel: null, rangeLabel: slot.rangeLabel,
          sourceSequencePosition: slot.position, ...(slot.status ? { status: slot.status } : {}) });
        continue;
      }
      const { signalSpan: span } = edge;
      if (hasSourcePosition(edge) && primary) {
        const selected = sliceSourceSpan(primary, slot.position, slot.width);
        if (selected) for (const branch of slot.branches) branch.sourceSignalSpan = selected;
      }
      const signalRangeLabel = formatTapRange(span);
      for (const branch of slot.branches) if (branch.signalSpan?.width > 1 && formatTapRange(branch.signalSpan)) {
        branch.routingNet ??= branch.net;
        branch.net = `${branch.signalSpan.signalId}${formatTapRange(branch.signalSpan)}`;
      }
      // Alias projection may name the outgoing edge after a reordered
      // destination. A source-port tap still describes the input's own bits.
      const sourceRangeLabel = hasSourcePosition(edge) ? labelRange(slot.position, slot.width) : null;
      const rangeLabel = split ? sourceRangeLabel || formatTapRange(edge.sourceSignalSpan) || signalRangeLabel : signalRangeLabel;
      const branchRoutingNet = split && slot.branches.length > 1
        ? (resolveTrunkNet ||= createBusTrunkNameResolver(fullGraph))(`${id}:branch:${branchPin}`) : null;
      let branchCarrier;
      if (branchRoutingNet) {
        const branchSpan = edge.sourceSignalSpan ?? readCarrierSpan(sourceNode, pin, inputSourceSpan, slot.position, slot.width);
        const branchRange = branchSpan?.signalId && formatTapRange(branchSpan);
        branchCarrier = { routingNet: branchRoutingNet, sharedAliasCarrier: true,
          ...(branchRange ? { sourceSignalSpan: branchSpan, sourceBusNet: `${branchSpan.signalId}${branchRange}` } : {}) };
      }
      const source = edge.sourceSignalSpan ?? span;
      const sourceNet = slot.branches.length > 1 && source?.signalId && formatTapRange(source)
        ? `${source.signalId}${formatTapRange(source)}` : null;
      taps.push({ pin: branchPin, net: sourceNet || edge.net,
        signalLabel: (slot.branches.length > 1 ? sourceNet : null) || edge.connectionLabel || edge.label || edge.net, rangeLabel,
        ...(hasSourcePosition(edge) ? { sourceSequencePosition: slot.position } : {}) });
      for (const branch of slot.branches) {
        if (split) { branch.source = id; branch.sourcePin = branchPin; }
        else { branch.target = id; branch.targetPin = branchPin; }
        if (branchCarrier) Object.assign(branch, branchCarrier);
      }
    }
    const trunkId = `${id}:trunk`;
    const syntheticNet = !split || !span;
    const projectedNet = (resolveTrunkNet ||= createBusTrunkNameResolver(fullGraph))(trunkId);
    const commonNet = syntheticNet ? projectedNet : `${span.signalId}[${span.left}:${span.right}]`;
    const occurrencePath = nodesByDisplayId.get(nodeId)?.ref?.occurrencePath;
    nodes.push({
      id, kind: "wiring", gateKind: kind, title: split ? "Split" : "Join",
      label: split ? "Split" : "Join", portDescriptors: descriptors, busWidth: width,
      busAdapter: { nodeId, pin, commonPin, commonNet, taps, ...(gaps?.hidden.length ? { hiddenTaps: gaps.hidden } : {}) },
      ref: { name: id, displayName: split ? "Split" : "Join", ...(occurrencePath?.length ? { occurrencePath } : {}) }
    });
    const logicalEdgeIds = sorted.flatMap((edge) => edge.logicalEdgeIds || [edge.id]);
    edges.push({
      id: trunkId, source: split ? nodeId : id, sourcePin: split ? pin : commonPin,
      target: split ? id : nodeId, targetPin: split ? commonPin : pin,
      net: commonNet,
      ...(carrier || (syntheticNet ? { syntheticNet: true } : { routingNet: projectedNet })),
      ...(primary && { logicalSignalRange: busRange(primary) }),
      label: primary ? formatBusRange(primary) : `${width} bit`, busWidth: width, logicalEdgeIds, busAdapterNodeId: id
    });
  }
}

function splitRangeLabeler(node, port, endpoints, width, edges, fullGraph, skipLabelCheck) {
  const valid = range => range && Number.isSafeInteger(range.msb) && Number.isSafeInteger(range.lsb) &&
    Math.abs(range.msb - range.lsb) + 1 === width;
  const fromRange = range => (position, count) => {
    const step = Math.sign(range.lsb - range.msb);
    const left = range.msb + step * position;
    return formatTapRange({ left, right: left + step * (count - 1) });
  };
  const unknown = () => null;
  if (node?.kind === "input" && valid(node.ref?.range)) return fromRange(node.ref.range);
  if (endpoints.length === 1 && endpoints[0].rootName && endpoints[0].width === width && endpoints[0].sequenceIndex === 0 &&
      valid({ msb: endpoints[0].left, lsb: endpoints[0].right })) {
    return fromRange({ msb: endpoints[0].left, lsb: endpoints[0].right });
  }
  const formal = port?.formalRange;
  const mixed = endpoints.some(endpoint => endpoint.rootName !== endpoints[0].rootName);
  if (mixed && valid(formal)) return fromRange(formal);
  if (endpoints.length === width && endpoints.every(endpoint => endpoint.width === 1 &&
      Number.isSafeInteger(endpoint.sequenceIndex) && endpoint.sequenceIndex >= 0 && endpoint.sequenceIndex < width)) {
    const lanes = new Map(endpoints.map(endpoint => [endpoint.sequenceIndex, endpoint]));
    if (lanes.size === width && endpoints.some(endpoint => Number.isSafeInteger(endpoint.bitIndex))) {
      return (start, count) => sourcePositionRangeLabel(lanes, start, count, skipLabelCheck);
    }
  }
  if (valid(formal)) return fromRange(formal);
  // A single visible slice cannot establish the range of other signals
  // concatenated on this output.
  if (mixed) return unknown;
  const first = edges[0]?.sourceSignalSpan ?? edges[0]?.signalSpan;
  const sameSignal = first?.signalId && edges.every(edge =>
    (edge.sourceSignalSpan ?? edge.signalSpan)?.signalId === first.signalId);
  const declared = sameSignal ? fullGraph.signalConnections?.signalRanges?.[first.signalId] : null;
  if (!valid(declared)) return unknown;
  // A concatenated output can reverse the order of an otherwise complete
  // declared signal. Only label unused slots with signal bits when observed
  // connections prove the same terminal-position mapping.
  const step = Math.sign(declared.lsb - declared.msb);
  return edges.every(edge => {
    const span = edge.sourceSignalSpan ?? edge.signalSpan;
    const start = edge.sourceSequencePosition, count = edge.busWidth || 1;
    return Number.isSafeInteger(start) && start >= 0 && start + count <= width &&
      span?.width === count && span.left === declared.msb + step * start &&
      span.right === declared.msb + step * (start + count - 1);
  }) ? fromRange(declared) : unknown;
}

function sourcePositionRangeLabel(lanes, start, width, skipLabelCheck) {
  if (width > MAXIMUM_LABEL_BITS) { skipLabelCheck(); return null; }
  const { rootName, bitIndex: first } = lanes.get(start);
  const last = lanes.get(start + width - 1).bitIndex;
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return null;
  const step = Math.sign(last - first);
  if (width > 1 && Math.abs(last - first) !== width - 1) return null;
  for (let index = 1; index < width; index++) {
    const lane = lanes.get(start + index);
    if (lane.rootName !== rootName || lane.bitIndex !== first + step * index) return null;
  }
  return first === last ? `[${first}]` : `[${first}:${last}]`;
}

function annotateInputSourceSpans(node, edges, fullGraph) {
  if (node?.kind !== "input") return null;
  const { range, parentName, name, displayName, rootDisplayName, bitIndex } = node.ref || {};
  const signalIds = fullGraph.signalConnections?.signalIds;
  const rootName = parentName || name;
  if (!(range?.width > 1) || !Number.isSafeInteger(range.msb) || !Number.isSafeInteger(range.lsb) ||
      !Object.hasOwn(signalIds || {}, rootName)) return null;

  const { msb: left, lsb: right, width } = range;
  const span = { signalId: signalIds[rootName], rootName, rootDisplayName: rootDisplayName || displayName, left, right, width };
  const step = Math.sign(right - left);
  for (const edge of edges) {
    const start = edge.sourceSequencePosition, count = edge.busWidth || 1;
    if (Number.isSafeInteger(bitIndex)) {
      if (count === 1) edge.sourceSignalSpan = { ...span, left: bitIndex, right: bitIndex, width: 1 };
      continue;
    }
    if (!Number.isSafeInteger(start) || start < 0 || start + count > width ||
        count > 1 && Math.abs(edge.sourceSequenceStep) !== 1) continue;
    const first = left + step * start;
    edge.sourceSignalSpan = { ...span, left: first, right: first + step * (count - 1), width: count };
  }
  return span;
}

function planWholePortFanout(span, width, edges) {
  if (span?.width !== width || edges.some(edge => !edge.sourceSignalSpan)) return null;
  const whole = [], taps = [];
  for (const edge of edges) (edge.sourceSignalSpan.width === width ? whole : taps).push(edge);
  const routingNet = whole[0]?.routingNet;
  if (!routingNet || whole.some(edge => edge.routingNet !== routingNet)) return null;

  const carrier = makeWholePortCarrier(span, routingNet);
  applyWholePortCarrier(whole, carrier);
  return { carrier, taps };
}

function makeWholePortCarrier(span, routingNet) {
  return {
    routingNet, sourceSignalSpan: span,
    sourceBusNet: `${span.signalId}${formatTapRange(span)}`,
    label: formatBusRange(span)
  };
}

function createOutputSpanReader(graph) {
  const facts = graph.signalConnections;
  const readResult = createResultSpanReader(graph);
  const rootById = new Map(Object.entries(facts?.signalIds || {}).map(([root, id]) => [id, root]));
  const indexes = new Map(), displayNamesByTerminal = new Map();
  let byTerminal, compactDisplayNames;
  return (node, pin, position, width) => {
    const port = node?.portDescriptors?.find(port => port.pin === pin);
    const rawPin = port?.rawPin || pin;
    const fragment = node?.signalFragment;
    const compact = fragment?.kind === "interval-slice" && port?.direction === "output";
    const range = compact
      ? sliceSourceSpan({ ...fragment, width: terminalDescriptorWidth(port) }, position, width)
      : readOutputRange(node?.id, rawPin, position, width);
    if (!range) return null;
    const { signalId, left, right } = range;
    const rootName = rootById.get(signalId);
    if (!rootName) return null;
    const displayName = compact ? (compactDisplayNames ??= collectCompactDisplayNames(graph.edges)).get(node.id)
      : readOutputDisplayName(node, rawPin, rootName);
    return readResult(node, { signalId, rootName, rootDisplayName: displayName || rootName, left, right, width }, position, width);
  };

  function readOutputDisplayName(node, pin, rootName) {
    const key = connectionKey(node.id, pin);
    if (!displayNamesByTerminal.has(key)) {
      const source = node.ref?.pins?.find(entry => entry.pin === pin);
      const references = source ? getConnectionSourceReferences(getPinConnectionStructure(source)) : [];
      displayNamesByTerminal.set(key, new Map(references.map(reference => [reference.rootName, reference.rootDisplayName])));
    }
    return displayNamesByTerminal.get(key).get(rootName);
  }

  function readOutputRange(nodeId, pin, position, width) {
    byTerminal ??= collectOutputRangeFacts(facts?.drivers || []);
    const key = connectionKey(nodeId, pin), records = byTerminal.get(key);
    if (!records?.length) return null;
    if (!indexes.has(key)) {
      // The facts index signals by declaration. Invert that mapping to verify
      // coverage by position on this output pin without expanding any range.
      const drivers = records.map((record, index) => ({ id: String(index), signalId: key,
        left: record.source?.left, right: record.source?.right,
        source: { signalId: record.signalId, left: record.left, right: record.right } }));
      indexes.set(key, records.some(record => record.endpoint.repeat || record.endpoint.unverified)
        ? null : createSignalIntervalIndex({ drivers }));
    }
    const found = indexes.get(key)?.queryDirect({ signalId: key, left: position, right: position + width - 1 });
    if (!found || found.partial || !found.matches.length || found.segments.some(segment => segment.count !== 1)) return null;
    return mergeOutputRanges(found.matches);
  }
}

function collectCompactDisplayNames(edges) {
  const displayNames = new Map();
  for (const edge of edges) {
    const proof = edge.compactDisplayProof, span = edge.signalSpan;
    // The compact fragment's input edge retains the original signal spelling
    // alongside the interval proof. The fragment label already includes a range.
    if (proof?.kind === "interval-slice" && span?.signalId === proof.signalId && span.rootDisplayName) {
      displayNames.set(edge.target, span.rootDisplayName);
    }
  }
  return displayNames;
}

function collectOutputRangeFacts(drivers) {
  const byTerminal = new Map();
  for (const record of drivers) {
    if (record.endpoint?.kind !== "cell") continue;
    const key = connectionKey(record.endpoint.nodeId, record.endpoint.rawPin || record.endpoint.pin);
    if (!byTerminal.has(key)) byTerminal.set(key, []);
    byTerminal.get(key).push(record);
  }
  return byTerminal;
}

function mergeOutputRanges(matches) {
  const { signalId, left } = matches[0].source;
  let right = matches[0].source.right, step = Math.sign(right - left);
  for (let index = 1; index < matches.length; index++) {
    const next = matches[index].source, gap = next.left - right;
    const nextStep = Math.sign(next.right - next.left);
    if (next.signalId !== signalId || Math.abs(gap) !== 1 || (step && step !== gap) || (nextStep && nextStep !== gap)) return null;
    step = gap;
    right = next.right;
  }
  return { signalId, left, right };
}

function applyWholePortCarrier(edges, carrier) {
  // Keep the destination signal identities while naming the shared trunk
  // after its source declaration.
  for (const edge of edges) Object.assign(edge, { connectionLabel: edge.label }, carrier);
}

function createBusTrunkNameResolver(...graphs) {
  const reserved = new Set();
  const reserve = (name) => {
    if (typeof name === "string" && (name.startsWith("bus-join:") || name.startsWith("bus-split:"))) reserved.add(name);
  };
  for (const graph of graphs) {
    for (const edge of graph.edges) {
      reserve(edge.net);
      reserve(edge.signalSpan?.signalId);
    }
    for (const name of Object.values(graph.signalConnections?.signalIds || {})) reserve(name);
    for (const name of graph.unroutedNets || []) reserve(name);
  }
  return (trunkId) => {
    if (!reserved.has(trunkId)) { reserved.add(trunkId); return trunkId; }
    // Each adapter owns its suffix sequence, so probes across all adapters
    // are bounded by the number of conflicting source names.
    let suffix = 1;
    while (reserved.has(`${trunkId}:display:${suffix}`)) suffix += 1;
    const name = `${trunkId}:display:${suffix}`;
    reserved.add(name);
    return name;
  };
}

function splitTrunkSpan(branches, width) {
  const first = branches[0]?.sourceSignalSpan ?? branches[0]?.signalSpan;
  if (!first?.rootName) return null;
  // Fanout can repeat or overlap intervals. Every branch still has to map
  // consistently to one contiguous, fully covered source sequence.
  let increasing = true, decreasing = true, covered = 0;
  for (const branch of branches) {
    const span = branch.sourceSignalSpan ?? branch.signalSpan;
    const start = branch.sourceSequencePosition;
    if (!span || span.signalId !== first.signalId || !Number.isSafeInteger(start) || start < 0 || start > covered ||
        !Number.isSafeInteger(span.width) || span.width < 1) return null;
    const end = start + span.width - 1;
    if (end >= width) return null;
    increasing &&= span.left === first.left + start && span.right === first.left + end;
    decreasing &&= span.left === first.left - start && span.right === first.left - end;
    if (!increasing && !decreasing) return null;
    covered = Math.max(covered, end + 1);
  }
  return covered === width ? { ...first, width, right: first.left + (increasing ? width - 1 : 1 - width) } : null;
}

function joinTrunkSpan(branches, width) {
  const first = branches[0]?.signalSpan;
  const last = branches.at(-1)?.signalSpan;
  if (first?.rootName && last && Math.abs(last.right - first.left) + 1 === width) {
    const step = Math.sign(last.right - first.left);
    let next = first.left;
    for (const { signalSpan: span } of branches) {
      if (!span || span.signalId !== first.signalId || span.left !== next || (span.right - span.left) * step < 0 ||
          span.width !== Math.abs(span.right - span.left) + 1) return null;
      next = span.right + step;
    }
    return { ...first, right: last.right, width };
  }
  return null;
}
