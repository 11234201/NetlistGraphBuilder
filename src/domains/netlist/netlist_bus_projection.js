import { isPreferredTimingRecord } from "../../timing/timing_records.js";
import { formatPortSelection } from "../../analysis/output_coverage.js";
import { getNetGroupKey } from "../../layout/layoutTopology.js";
import { DEFAULT_MAXIMUM_MATERIALIZED_BITS, getConnectionSourceReferences, getPinConnectionStructure } from "../../netlist/connection_resolver.js";
import { createSignalIntervalIndex } from "../../netlist/signal_interval_index.js";
import { createSplitLoadReader, planSplitGaps } from "./netlist_split_slots.js";
import { busRange, createInputSpanReader, createResultSpanReader, sliceBusSpan as sliceSourceSpan } from "./bus_terminal_ranges.js";

// Display projection only. The full graph keeps the structural driver and
// object identities used by hierarchy, path, timing, and detail queries.
export const NETLIST_BUS_PROJECTION_VERSION = 15;

// Projection shares one per-graph allowance across overlap refinement and
// Split gaps. Label verification bounds a single scan and never spends it.
export const MAXIMUM_PROJECTION_BITS = DEFAULT_MAXIMUM_MATERIALIZED_BITS;
export const MAXIMUM_LABEL_BITS = DEFAULT_MAXIMUM_MATERIALIZED_BITS;

export function projectNetlistPath(graph, path) {
  if (!path || !graph.busProjection && !graph.nodes.some(node => node.kind === "constant" && node.logicalNodeIds?.length)) return path;
  const { displayNodeIds = {}, displayEdgeIds = {} } = graph.busProjection || {};
  const edgeIds = new Set([...path.edgeIds].flatMap((id) => Object.hasOwn(displayEdgeIds, id) ? displayEdgeIds[id] : [id]));
  const nodeIds = new Set([...path.nodeIds].map((id) => Object.hasOwn(displayNodeIds, id) ? displayNodeIds[id] : id));
  for (const edge of graph.edges) {
    if (edgeIds.has(edge.id)) { nodeIds.add(edge.source); nodeIds.add(edge.target); }
  }
  return { ...path, logicalEdgeIds: path.edgeIds, logicalNodeIds: path.nodeIds, edgeIds, nodeIds };
}

export function projectNetlistBuses(graph, fullGraph = graph) {
  // A concatenation can supply a multi-bit pin exclusively from scalar nets.
  // Alias folding can also remove signal spans from selected vector bits.
  if (!graph.edges.some((edge) => edge.signalSpan?.width > 0) &&
      !graph.nodes.some(node => wholePortRange(node) || portRoot(node) || node.kind === "cell" &&
        node.pinEndpoints?.some(endpoint => !endpoint.unresolved &&
          (endpoint.connectionIndex > 0 || endpoint.compactConnection)))) return graph;
  const { bundled, displayNodeIds } = projectPrimaryBusPorts(graph.nodes);
  const nodes = [], nodesByDisplayId = new Map();
  const terminalAliases = new Map(), lanePositions = new Map();
  for (const node of graph.nodes) {
    for (const endpoint of node.pinEndpoints || []) {
      lanePositions.set(terminalKey(node.id, endpoint.pin), endpoint.sequenceIndex);
    }
    if (Number.isSafeInteger(node.ref?.sequenceIndex)) {
      lanePositions.set(terminalKey(node.id, node.label), node.ref.sequenceIndex);
    }
  }
  for (const source of graph.nodes) {
    const node = bundled.get(source.id) || mergeCellTerminals(source, terminalAliases);
    if (!nodesByDisplayId.has(node.id)) {
      nodesByDisplayId.set(node.id, node);
      nodes.push(node);
    }
  }

  const buckets = new Map(), scalars = [];
  for (const edge of graph.edges) {
    const source = bundled.get(edge.source), target = bundled.get(edge.target);
    const projected = { ...edge,
      source: source?.id || edge.source, target: target?.id || edge.target,
      sourcePin: source?.label || terminalAliases.get(terminalKey(edge.source, edge.sourcePin)) || edge.sourcePin,
      targetPin: target?.label || terminalAliases.get(terminalKey(edge.target, edge.targetPin)) || edge.targetPin,
      sourceSequencePosition: lanePositions.get(terminalKey(edge.source, edge.sourcePin)),
      targetSequencePosition: lanePositions.get(terminalKey(edge.target, edge.targetPin))
    };
    if (!edge.signalSpan?.width) {
      scalars.push(projected);
      continue;
    }
    const key = JSON.stringify([projected.source, projected.sourcePin, projected.target, projected.targetPin, edge.signalSpan.signalId]);
    const bucket = buckets.get(key);
    if (bucket) bucket.push(projected);
    else buckets.set(key, [projected]);
  }
  let edges = scalars;
  const mergedRuns = new Map();
  const appendRun = run => {
    const edge = createBusEdge(run);
    edges.push(edge);
    if (run.length > 1) mergedRuns.set(edge, run);
  };
  for (const bucket of buckets.values()) {
    bucket.sort((a, b) => a.signalSpan.left - b.signalSpan.left || compare(a.id, b.id));
    let run = [];
    for (const edge of bucket) {
      const previous = run.at(-1);
      if (previous && !canMergeAdjacent(run, edge)) {
        appendRun(run);
        run = [];
      }
      run.push(edge);
    }
    if (run.length) appendRun(run);
  }
  const overlapProjection = expandOverlappingSourceIntervals(edges, mergedRuns, nodesByDisplayId, fullGraph);
  edges = overlapProjection.edges;
  const adapters = addTerminalAdapters(nodes, edges, nodesByDisplayId, fullGraph, {
    focused: graph.view?.mode === "focused", unroutedNets: graph.unroutedNets, remainingSplitBits: overlapProjection.remainingBits
  });
  const projectionDiagnostics = [...overlapProjection.diagnostics, ...adapters.diagnostics];
  const displayEdgeIds = new Map();
  for (const edge of edges) {
    for (const id of edge.logicalEdgeIds || [edge.id]) {
      const ids = displayEdgeIds.get(id);
      if (ids) ids.push(edge.id);
      else displayEdgeIds.set(id, [edge.id]);
    }
  }
  return {
    ...graph, nodes, edges,
    ...(projectionDiagnostics.length ? { diagnostics: [...(graph.diagnostics || []), ...projectionDiagnostics] } : {}),
    busProjection: {
      version: NETLIST_BUS_PROJECTION_VERSION,
      detailBudget: { maximumBits: MAXIMUM_PROJECTION_BITS, overlapBits: MAXIMUM_PROJECTION_BITS - overlapProjection.remainingBits,
        splitBits: overlapProjection.remainingBits - adapters.remainingSplitBits, remainingBits: adapters.remainingSplitBits,
        maximumLabelBits: MAXIMUM_LABEL_BITS, skippedLabelChecks: adapters.skippedLabelChecks },
      displayNodeIds: Object.fromEntries(displayNodeIds),
      displayEdgeIds: Object.fromEntries(displayEdgeIds)
    },
    layoutContract: "netlist-bus-projection"
  };
}

// Overview also uses declaration-level primary ports. Keep this projection
// independent of cell pin aggregation and the Split/Join display adapters.
export function projectPrimaryBusPorts(nodes) {
  const bundled = new Map(), displayNodeIds = new Map(), groups = new Map();
  for (const node of nodes) {
    const range = wholePortRange(node);
    if (range) bundled.set(node.id, { ...node, label: `${node.label} [${range.msb}:${range.lsb}]`, busWidth: range.width });
    const root = portRoot(node);
    if (!root) continue;
    const key = JSON.stringify([node.kind, root]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(node);
  }
  for (const group of groups.values()) {
    group.sort((a, b) => compare(a.id, b.id));
    const first = group[0], root = portRoot(first);
    const range = first.ref.range;
    const completeInputRange = first.kind === "input" &&
      Number.isSafeInteger(range.msb) && Number.isSafeInteger(range.lsb) &&
      Math.abs(range.msb - range.lsb) + 1 === range.width;
    if (group.length < 2 && !completeInputRange && !first.outputCoverage) continue;
    const id = `bus-port:${JSON.stringify([first.kind, root])}`;
    const baseLabel = first.ref?.rootDisplayName || root;
    const memberIds = group.map((node) => node.id);
    const members = group.map((node) => node.ref.bitIndex).sort((a, b) => range.msb < range.lsb ? a - b : b - a);
    const label = `${baseLabel} ${completeInputRange
      ? `[${range.msb}:${range.lsb}]` : formatPortSelection(members)}`;
    let timing;
    for (const member of group) {
      if (member.timing && (!timing || isPreferredTimingRecord(member.timing, timing))) timing = member.timing;
    }
    const node = {
      ...first, id, label, order: Math.min(...group.map(({ order }) => order ?? 0)),
      ...(timing ? { timing } : {}),
      logicalNodeIds: memberIds,
      logicalPorts: group.map((member) => ({
        id: member.id, name: member.ref.name, kind: member.kind,
        ...(member.ref.occurrencePath ? { occurrencePath: member.ref.occurrencePath } : {})
      })),
      ref: { ...first.ref, name: root, displayName: baseLabel, range, bitIndex: undefined, parentName: undefined },
      busWidth: completeInputRange ? range.width : members.length,
      isFocusedRoot: group.some((member) => member.isFocusedRoot),
      isActiveFocusedRoot: group.some((member) => member.isActiveFocusedRoot)
    };
    for (const member of memberIds) {
      bundled.set(member, node);
      displayNodeIds.set(member, id);
    }
  }
  return { bundled, displayNodeIds };
}

// A physical input pin cannot receive overlapping routes from different
// source-owned trees. Bus projection handles multi-bit joins; this final
// display projection also covers scalar Buses and individual Bits terminals.
export function projectForeignTerminalJoins(graph, fullGraph = graph) {
  const byTerminal = new Map();
  for (const edge of graph.edges) {
    const key = terminalKey(edge.target, edge.targetPin);
    if (!byTerminal.has(key)) byTerminal.set(key, []);
    byTerminal.get(key).push(edge);
  }
  const conflicts = [...byTerminal].filter(([, edges]) => edges.length > 1 &&
    new Set(edges.map(getNetGroupKey)).size > 1).sort(([a], [b]) => compare(a, b));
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

function validWidth(width) { return Number.isSafeInteger(width) && width > 0 ? width : null; }

function wholePortRange(node) {
  if (node.kind !== "input" && node.kind !== "output" || node.ref?.bitIndex !== undefined) return null;
  const range = node.ref?.range;
  return range?.width > 1 && Number.isSafeInteger(range.msb) && Number.isSafeInteger(range.lsb) ? range : null;
}

function portRoot(node) {
  return ["input", "output"].includes(node.kind) && node.ref?.parentName && node.ref.range?.width > 1
    ? node.ref.parentName : null;
}

function terminalKey(nodeId, pin) {
  return JSON.stringify([nodeId, pin]);
}

function mergeCellTerminals(node, aliases) {
  if (node.kind !== "cell" || !node.pinEndpoints?.length) return node;
  const endpointByPin = new Map(node.pinEndpoints.map(endpoint => [endpoint.pin, endpoint]));
  const groups = new Map(), formalNames = new Map((node.ref?.pins || []).map((pin) =>
    [pin.pin, pin.pinDisplayName || pin.pin]));
  for (const descriptor of node.portDescriptors || []) {
    const raw = descriptor.rawPin || descriptor.pin;
    if (!groups.has(raw)) groups.set(raw, []);
    groups.get(raw).push(descriptor);
  }
  if ([...groups.values()].every((descriptors) => descriptors.length === 1) &&
      !node.pinEndpoints.some(endpoint => endpoint.compactConnection)) return node;
  const portDescriptors = [];
  for (const [raw, descriptors] of groups) {
    if (descriptors.length === 1) {
      const [descriptor] = descriptors;
      const endpoint = endpointByPin.get(descriptor.pin);
      portDescriptors.push(endpoint?.compactConnection
        ? { ...descriptor, busWidth: logicalPinWidth(descriptor) } : descriptor);
      continue;
    }
    const pin = formalNames.get(raw) || raw;
    for (const descriptor of descriptors) aliases.set(terminalKey(node.id, descriptor.pin), pin);
    const busWidth = descriptors.reduce((total, descriptor) => total + logicalPinWidth(descriptor), 0);
    portDescriptors.push({ ...descriptors[0], pin, busWidth,
      logicalPins: descriptors.map((descriptor) => descriptor.pin) });
  }
  return { ...node, portDescriptors };

  function logicalPinWidth(descriptor) {
    const endpoint = endpointByPin.get(descriptor.pin);
    const width = endpoint?.width ?? terminalDescriptorWidth(descriptor);
    return (endpoint?.connectionRepetitions || []).reduce((bits, repeat) => bits * repeat.count, width);
  }
}

function canMergeAdjacent(run, next) {
  const previous = run.at(-1), left = previous.signalSpan, right = next.signalSpan;
  if (left.width !== 1 || right.width !== 1 || right.left - left.right !== 1) return false;
  // A fanout hub can hide the original source slot. Adjacent destination
  // bits fed by the same physical signal are repeated loads. Keep them on
  // that signal and let the destination Join preserve their positions.
  if ((previous.sourceSequencePosition === undefined || next.sourceSequencePosition === undefined) &&
      getNetGroupKey(previous) === getNetGroupKey(next)) return false;
  for (const field of ["sourceSequencePosition", "targetSequencePosition"]) {
    if (next[field] === undefined || previous[field] === undefined) continue;
    const step = next[field] - previous[field];
    if (Math.abs(step) !== 1 || run.length > 1 && step !== previous[field] - run.at(-2)[field]) return false;
  }
  return true;
}

function createBusEdge(run) {
  const first = run[0], original = first.signalSpan;
  const width = run.reduce((sum, edge) => sum + edge.signalSpan.width, 0);
  const forward = run.length > 1 && (sequenceStep(run, "sourceSequencePosition") || sequenceStep(run, "targetSequencePosition")) === 1;
  const left = run.length === 1 || forward ? original.left : run.at(-1).signalSpan.right;
  const right = run.length === 1 ? original.right : forward ? run.at(-1).signalSpan.right : original.left;
  const signalSpan = { ...original, left, right, width };
  const id = run.length === 1 ? first.id
    : `bus-wire:${JSON.stringify([first.source, first.sourcePin, first.target, first.targetPin, original.signalId, left, right])}`;
  const label = width > 1 ? formatBusRange(signalSpan) : first.label;
  const routingNet = width > 1
    ? `bus:${JSON.stringify([width, run.map((edge) => edge.routingNet ?? edge.net).sort(compare)])}`
    : first.routingNet;
  return {
    // Only merged lanes need a new identity. A compact slice already has
    // its own selectable net, distinct from the wider trunk feeding it.
    ...first, id, net: run.length > 1 ? original.signalId : first.net, label, signalSpan, busWidth: width,
    sourceSequencePosition: firstDefinedPosition(run, "sourceSequencePosition"),
    targetSequencePosition: firstDefinedPosition(run, "targetSequencePosition"),
    sourceSequenceStep: sequenceStep(run, "sourceSequencePosition") || undefined,
    targetSequenceStep: sequenceStep(run, "targetSequencePosition") || undefined,
    logicalEdgeIds: run.flatMap((edge) => edge.logicalEdgeIds || [edge.id]),
    routingNet
  };
}

function formatBusRange({ rootDisplayName, rootName, left, right }) {
  const name = rootDisplayName || rootName || "";
  return `${name}${name.startsWith("\\") ? " " : ""}${formatTapRange({ left, right })}`;
}

function sequenceStep(run, field) {
  const step = run[1]?.[field] - run[0][field];
  return Math.abs(step) === 1 &&
    run.every((edge, index) => edge[field] === run[0][field] + index * step) ? step : 0;
}

function firstDefinedPosition(run, field) {
  let minimum;
  for (const edge of run) if (Number.isSafeInteger(edge[field]) && (minimum === undefined || edge[field] < minimum)) minimum = edge[field];
  return minimum;
}

function expandOverlappingSourceIntervals(edges, mergedRuns, nodesByDisplayId, fullGraph) {
  const widths = terminalWidths(nodesByDisplayId);
  const terminalWidth = edge => widths.get(edge.source)?.get(edge.sourcePin) || nodesByDisplayId.get(edge.source)?.busWidth || 1;
  // Keep the tail of each terminal's circular list. The next slot at
  // the tail is its first edge. Only carrier candidates need an array.
  const terminalEdges = new Map(), next = new Uint32Array(edges.length);
  for (let index = 0; index < edges.length; index++) {
    const edge = edges[index];
    const key = terminalKey(edge.source, edge.sourcePin);
    const tail = terminalEdges.get(key);
    next[index] = tail === undefined ? index : next[tail];
    if (tail !== undefined) next[tail] = index;
    terminalEdges.set(key, index);
  }
  const directCarrierEdges = new Set();
  for (const [key, tail] of terminalEdges) {
    const [nodeId] = JSON.parse(key), node = nodesByDisplayId.get(nodeId);
    const { range, parentName, name } = node?.ref || {};
    if (node?.kind !== "input" || range?.width !== terminalWidth(edges[next[tail]]) ||
        !Number.isSafeInteger(range.msb) || !Number.isSafeInteger(range.lsb) ||
        !Object.hasOwn(fullGraph.signalConnections?.signalIds || {}, parentName || name)) continue;
    const list = [];
    for (let i = next[tail]; ; i = next[i]) {
      list.push(edges[i]);
      if (i === tail) break;
    }
    const validPosition = edge => Number.isSafeInteger(edge.sourceSequencePosition) && edge.sourceSequencePosition >= 0 &&
      edge.sourceSequencePosition + (edge.busWidth || 1) <= range.width &&
      ((edge.busWidth || 1) === 1 || Math.abs(edge.sourceSequenceStep) === 1);
    if (!list.every(validPosition)) continue;
    const whole = list.filter(edge => (edge.busWidth || 1) === range.width);
    const routingNet = whole[0]?.routingNet;
    if (routingNet && whole.every(edge => edge.routingNet === routingNet)) {
      for (const edge of whole) directCarrierEdges.add(edge);
    }
  }
  const bySource = new Map();
  for (const edge of edges) {
    const width = edge.busWidth || 1, start = edge.sourceSequencePosition;
    if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(width) || width < 1 ||
        start + width > terminalWidth(edge) || directCarrierEdges.has(edge)) continue;
    const sourceKey = terminalKey(edge.source, edge.sourcePin);
    if (!bySource.has(sourceKey)) bySource.set(sourceKey, new Map());
    const intervals = bySource.get(sourceKey), key = JSON.stringify([start, width]);
    if (!intervals.has(key)) intervals.set(key, { start, end: start + width, edges: [] });
    intervals.get(key).edges.push(edge);
  }

  const replacements = new Map();
  let remainingBits = MAXIMUM_PROJECTION_BITS, omittedOverlapClusters = 0, unresolvedOverlapClusters = 0;
  for (const [, intervals] of [...bySource].sort(([a], [b]) => compare(a, b))) {
    const ordered = [...intervals.values()].sort((a, b) => a.start - b.start || a.end - b.end);
    let cluster = [], furthest = 0;
    for (const interval of ordered) {
      if (cluster.length && interval.start >= furthest) {
        acceptCluster(cluster);
        cluster = [];
        furthest = 0;
      }
      cluster.push(interval);
      furthest = Math.max(furthest, interval.end);
    }
    acceptCluster(cluster);
  }
  const diagnostics = [];
  if (omittedOverlapClusters) diagnostics.push({ code: "vector-width-limit", operation: "netlist.bus-projection",
    severity: "warning", partial: true, reason: "bit-detail-budget",
    maximumMaterializedBits: MAXIMUM_PROJECTION_BITS, omittedOverlapClusters });
  if (unresolvedOverlapClusters) diagnostics.push({ code: "bus-overlap-unresolved", operation: "netlist.bus-projection",
    severity: "warning", partial: true, reason: "compact-source-interval", unresolvedOverlapClusters });
  const expanded = replacements.size ? edges.flatMap(edge => replacements.get(edge) || edge) : edges;
  return { edges: expanded, diagnostics, remainingBits };

  function acceptCluster(cluster) {
    if (cluster.length < 2) return;
    const wide = cluster.flatMap(interval => interval.edges).filter(edge => (edge.busWidth || 1) > 1);
    const parts = wide.map(edge => mergedRuns.get(edge));
    const valid = parts.every((run, index) => run?.length === wide[index].busWidth &&
      new Set(run.map(part => part.sourceSequencePosition)).size === wide[index].busWidth &&
      run.every(part => part.signalSpan?.width === 1 && part.source === wide[index].source &&
        part.sourcePin === wide[index].sourcePin && Number.isSafeInteger(part.sourceSequencePosition) &&
        part.sourceSequencePosition >= wide[index].sourceSequencePosition &&
        part.sourceSequencePosition < wide[index].sourceSequencePosition + wide[index].busWidth));
    if (!valid) { unresolvedOverlapClusters++; return; }
    const requestedBits = parts.reduce((total, run) => total + run.length, 0);
    if (requestedBits > remainingBits) { omittedOverlapClusters++; return; }
    remainingBits -= requestedBits;
    for (let index = 0; index < wide.length; index++) replacements.set(wide[index],
      [...parts[index]].sort((a, b) => a.sourceSequencePosition - b.sourceSequencePosition || compare(a.id, b.id)));
  }
}

function terminalWidths(nodesByDisplayId, inputCandidates) {
  const widths = new Map();
  for (const [id, node] of nodesByDisplayId) {
    if (inputCandidates) {
      // Defer inherited and computed kinds to the sorted group lookup.
      const kind = Object.getOwnPropertyDescriptor(node, "kind");
      if (!kind || !("value" in kind) || kind.value === "input") inputCandidates.add(id);
    }
    const descriptors = node.portDescriptors;
    if (!descriptors) continue;
    // Missing descriptors fall back to the node width or one. On scalar
    // nodes keep only wide pins, respecting the last descriptor for each pin.
    let pins;
    const entries = descriptors.map(port => [port.pin, terminalDescriptorWidth(port)]);
    for (const [pin, width] of entries) {
      if (width > 1 || "busWidth" in node) (pins ??= new Map()).set(pin, width);
      else pins?.delete(pin);
    }
    if (pins?.size) widths.set(id, pins);
  }
  return widths;
}

function addTerminalAdapters(nodes, edges, nodesByDisplayId, fullGraph, { focused, unroutedNets, remainingSplitBits }) {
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
      const key = hasSourcePosition(edge) ? `position:${JSON.stringify([edge.sourceSequencePosition, edge.busWidth || 1])}` : `edge:${edge.id}`;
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

function terminalDescriptorWidth(port) {
  for (const width of [port.busWidth, port.actualWidth, port.formalWidth]) {
    if (Number.isSafeInteger(width) && width > 0) return width;
  }
  return 1;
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
    const key = terminalKey(node.id, pin);
    if (!displayNamesByTerminal.has(key)) {
      const source = node.ref?.pins?.find(entry => entry.pin === pin);
      const references = source ? getConnectionSourceReferences(getPinConnectionStructure(source)) : [];
      displayNamesByTerminal.set(key, new Map(references.map(reference => [reference.rootName, reference.rootDisplayName])));
    }
    return displayNamesByTerminal.get(key).get(rootName);
  }

  function readOutputRange(nodeId, pin, position, width) {
    byTerminal ??= collectOutputRangeFacts(facts?.drivers || []);
    const key = terminalKey(nodeId, pin), records = byTerminal.get(key);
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
    const key = terminalKey(record.endpoint.nodeId, record.endpoint.rawPin || record.endpoint.pin);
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

function formatTapRange(span) {
  if (!Number.isSafeInteger(span?.left) || !Number.isSafeInteger(span?.right)) return null;
  return span.left === span.right ? `[${span.left}]` : `[${span.left}:${span.right}]`;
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

function compare(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}
