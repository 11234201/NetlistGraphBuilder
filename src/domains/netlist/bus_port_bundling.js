import { isPreferredTimingRecord } from "../../timing/timing_records.js";
import { formatPortSelection } from "../../analysis/output_coverage.js";
import { getNetGroupKey } from "../../layout/layoutTopology.js";
import { connectionKey } from "../../netlist/connection_key.js";
import { formatBusRange, terminalDescriptorWidth, compare } from "./bus_projection_policy.js";

export function bundleBusTerminals(graph) {
  // A concatenation can supply a multi-bit pin exclusively from scalar nets.
  // Alias folding can also remove signal spans from selected vector bits.
  if (!graph.edges.some((edge) => edge.signalSpan?.width > 0) &&
      !graph.nodes.some(node => wholePortRange(node) || portRoot(node) || node.kind === "cell" &&
        node.pinEndpoints?.some(endpoint => !endpoint.unresolved &&
          (endpoint.connectionIndex > 0 || endpoint.compactConnection)))) return null;
  const { bundled, displayNodeIds } = projectPrimaryBusPorts(graph.nodes);
  const nodes = [], nodesByDisplayId = new Map();
  const terminalAliases = new Map(), lanePositions = new Map();
  for (const node of graph.nodes) {
    for (const endpoint of node.pinEndpoints || []) {
      lanePositions.set(connectionKey(node.id, endpoint.pin), endpoint.sequenceIndex);
    }
    if (Number.isSafeInteger(node.ref?.sequenceIndex)) {
      lanePositions.set(connectionKey(node.id, node.label), node.ref.sequenceIndex);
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
    const sourceKey = connectionKey(edge.source, edge.sourcePin), targetKey = connectionKey(edge.target, edge.targetPin);
    const projected = { ...edge,
      source: source?.id || edge.source, target: target?.id || edge.target,
      sourcePin: source?.label || terminalAliases.get(sourceKey) || edge.sourcePin,
      targetPin: target?.label || terminalAliases.get(targetKey) || edge.targetPin,
      sourceSequencePosition: lanePositions.get(sourceKey),
      targetSequencePosition: lanePositions.get(targetKey)
    };
    if (!edge.signalSpan?.width) {
      scalars.push(projected);
      continue;
    }
    const key = connectionKey(projected.source, projected.sourcePin, projected.target, projected.targetPin, edge.signalSpan.signalId);
    const bucket = buckets.get(key);
    if (bucket) bucket.push(projected);
    else buckets.set(key, [projected]);
  }
  const edges = scalars;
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
  return { nodes, edges, displayNodeIds, nodesByDisplayId, mergedRuns };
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
    const key = connectionKey(node.kind, root);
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

function wholePortRange(node) {
  if (node.kind !== "input" && node.kind !== "output" || node.ref?.bitIndex !== undefined) return null;
  const range = node.ref?.range;
  return range?.width > 1 && Number.isSafeInteger(range.msb) && Number.isSafeInteger(range.lsb) ? range : null;
}

function portRoot(node) {
  return ["input", "output"].includes(node.kind) && node.ref?.parentName && node.ref.range?.width > 1
    ? node.ref.parentName : null;
}

export function mergeCellTerminals(node, aliases) {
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
    for (const descriptor of descriptors) aliases.set(connectionKey(node.id, descriptor.pin), pin);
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
