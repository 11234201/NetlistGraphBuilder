import { graphNetEdges } from "../../analysis/inspector_graph_index.js";
import { createObjectRef } from "../../contracts/object_ref.js";
import { isImmutableSnapshot } from "../../foundation/immutable_snapshot.js";
import { expressionNodeToObjectRef, findExpressionNode, isExpressionNode } from "./expression_objects.js";

export function graphNodeToObjectRef(node, { documentId, unitId }) {
  if (!node || !documentId || !unitId) return null;
  const providerRef = node.providerObjectRef || node.ref?.providerObjectRef;
  if (providerRef) return createObjectRef({ documentId, unitId: providerRef.moduleName,
    kind: providerRef.kind, localId: providerRef.canonicalId, occurrencePath: providerRef.occurrencePath,
    ...(providerRef.terminalId && { terminalId: providerRef.terminalId }) });
  if (node.hierarchyRootModuleName && node.objectRef) {
    return createObjectRef({ documentId, unitId, kind: "cross-path", localId: node.id });
  }
  if (isExpressionNode(node)) return expressionNodeToObjectRef(node, { documentId, unitId });
  return createObjectRef({
    documentId,
    unitId,
    kind: node.kind,
    localId: node.kind === "hub" ? node.ref?.localId || node.id : node.ref?.instance || node.ref?.name || node.ref?.localId || node.id,
    occurrencePath: node.ref?.occurrencePath
  });
}

export function objectRefToNodeId(ref, graph) {
  if (ref && (graph?.providerSourceRefs === true || graph?.view?.providerTrace === true)) {
    const node = graph.nodes.find(node => providerNodeMatches(node, ref.kind, ref.localId, ref.occurrencePath, ref.unitId));
    if (node) return node.id;
  }
  // A canonical net root is available while the destination occurrence's
  // first graph is still being prepared.
  if (ref?.kind === "net") return `net:${ref.localId}`;
  if (!ref || !graph) return null;
  return findGraphNodeByName(graph, ref.kind, ref.localId, ref.occurrencePath)?.id || null;
}

// Older mixed graphs exposed every assign when one chain could not fold.
// Resolve only proven folded IDs. A graph ID cannot recover escaped names
// or the selected lane, so use the canonical LHS recorded by normalization.
export function resolveFoldedAliasRoots(graph, rootIds, activeRootId, rootNetIds) {
  const ids = Array.isArray(rootIds) ? rootIds : [rootIds];
  if (!graph?.aliases?.length || !ids.some(id => typeof id === "string" && id.startsWith("assign:"))) return null;
  const requested = new Set(ids), replacements = new Map();
  for (const { nodeId, lhs } of graph.aliases) {
    if (requested.has(nodeId) && typeof lhs === "string" && lhs) replacements.set(nodeId, lhs);
  }
  if (!replacements.size) return null;
  const resolve = id => replacements.has(id) ? `net:${replacements.get(id)}` : id;
  return {
    rootNodeIds: ids.map(resolve),
    activeRootNodeId: resolve(activeRootId),
    // Explicit net roots take precedence over net: IDs in the view query.
    ...(rootNetIds && { rootNetIds: [...new Set([].concat(rootNetIds, [...replacements.values()]))] })
  };
}

export function findGraphNodeById(graph, id) {
  if (!graph || !id) return null;
  const mapped = Object.hasOwn(graph.busProjection?.displayNodeIds || {}, id)
    ? graph.busProjection.displayNodeIds[id] : id;
  return graph.nodes.find(node => node.id === id || node.id === mapped) || null;
}

export function findGraphNodeByName(graph, kind, name, occurrencePath) {
  return findGraphNodesByName(graph, kind, name, occurrencePath)[0] || null;
}

// A declaration selection must not inherit the ID of an invisible first
// bit. A bit selection still keeps its own logical ID in both modes.
export function displayedPartialPort(graph, ref) {
  if (!graph?.hiddenOutputBits || !["output", "port"].includes(ref?.kind)) return null;
  const port = findGraphNodeByName(graph, "output", ref.localId, ref.occurrencePath);
  return port?.outputCoverage && (port.ref.parentName || port.ref.name) === ref.localId ? port : null;
}

export function graphTerminalPorts(node, terminalId) {
  if (!terminalId || node?.kind !== "cell") return [];
  // Positioned ports can omit logicalPins. The projection descriptors keep
  // the actual slot membership of a compact physical pin.
  const matches = port =>
    port.pin === terminalId || port.rawPin === terminalId || port.terminalId === terminalId ||
    port.logicalPins?.includes(terminalId);
  const descriptors = node.portDescriptors?.filter(matches);
  return descriptors?.length ? descriptors : (node.ports || []).filter(matches);
}

export function findGraphPinSelection(graph, nodeId, terminalId) {
  if (!terminalId || !graph) return {};
  const node = findGraphNodeById(graph, nodeId);
  const ports = graphTerminalPorts(node, terminalId);
  if (!ports.length) return {};
  const names = new Set(ports.map(port => port.pin));
  const edgeIds = [], adapters = new Set();
  for (const edge of graph.edges) {
    if ((edge.target === node.id && names.has(edge.targetPin)) ||
        (edge.source === node.id && names.has(edge.sourcePin))) {
      edgeIds.push(edge.id);
      if (edge.busAdapterNodeId) adapters.add(edge.busAdapterNodeId);
    }
  }
  if (adapters.size) {
    const seen = new Set(edgeIds);
    for (const edge of graph.edges) {
      if (!seen.has(edge.id) && adapters.has(edge.busAdapterNodeId)) edgeIds.push(edge.id);
    }
  }
  return { terminalId, edgeIds, pinIds: [...new Set([terminalId, ...ports.map(port => port.terminalId ?? port.pin)])] };
}

// Restoring the active root, selection and Inspector often resolves the
// same name several times in one commit. Keep just the last lookup per
// immutable graph. A missing provider path differs from an empty root path.
const lastLookup = new WeakMap();
export function findGraphNodesByName(graph, kind, name, occurrencePath) {
  if (!graph || !name) return [];
  if (!isImmutableSnapshot(graph)) return lookupNodes(graph, kind, name, occurrencePath);
  const previous = lastLookup.get(graph);
  if (previous && previous.kind === kind && previous.name === name && sameOccurrencePath(previous.path, occurrencePath)) {
    return previous.nodes.slice();
  }
  const nodes = lookupNodes(graph, kind, name, occurrencePath);
  const path = Array.isArray(occurrencePath) ? [...occurrencePath] : occurrencePath;
  lastLookup.set(graph, { kind, name, path, nodes });
  return nodes.slice();
}

export function sameOccurrencePath(left, right) {
  return (left === undefined && right === undefined) || (Array.isArray(left) && Array.isArray(right) &&
    left.length === right.length && left.every((part, i) => part === right[i]));
}

function lookupNodes(graph, kind, name, occurrencePath) {
  if (graph.providerSourceRefs === true || graph.view?.providerTrace === true) {
    const providerMatches = graph.nodes.filter(node => providerNodeMatches(node, kind, name, occurrencePath));
    if (providerMatches.length) return providerMatches;
  }
  if (kind === "cross-path") {
    return graph.view?.mode === "cross-hierarchy-path" ? graph.nodes.filter(node => node.id === name) : [];
  }
  if (kind === "expression") {
    const node = findExpressionNode(graph, { kind, localId: name, occurrencePath });
    return node ? [node] : [];
  }
  if (kind === "hub") {
    const hubs = graph.nodes.filter(node => node.kind === "hub" && occurrenceMatches(node.ref?.occurrencePath, occurrencePath));
    const stable = hubs.filter(node => node.ref?.localId === name);
    if (stable.length) return stable;
    const byId = hubs.filter(node => node.id === name);
    return byId.length ? byId : hubs.filter(node => !node.ref?.localId && node.ref?.name === name);
  }
  const accepts = nodeKind => kind === "port" ? ["input", "output"].includes(nodeKind) : nodeKind === kind;
  const exact = graph.nodes.filter(node => accepts(node.kind) && (
    ((node.ref?.instance || node.ref?.name || node.ref?.localId || node.label || node.id) === name || node.id === name) &&
      occurrenceMatches(node.ref?.occurrencePath, occurrencePath) ||
    (node.logicalPorts || []).some(member => accepts(member.kind) && member.name === name &&
      occurrenceMatches(member.occurrencePath, occurrencePath))
  ));
  if (exact.length || !["port", "input", "output"].includes(kind)) return exact;
  // A declaration is represented by several real bit ports in bits mode.
  // The parentName field is source evidence, never a parsed display label.
  return graph.nodes.filter(node => accepts(node.kind) && node.ref?.parentName === name &&
    occurrenceMatches(node.ref?.occurrencePath, occurrencePath)).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function providerNodeMatches(node, kind, name, occurrencePath, unitId) {
  const ref = node.providerObjectRef || node.ref?.providerObjectRef;
  return Boolean(ref && ref.canonicalId === name && (!unitId || ref.moduleName === unitId) &&
    (ref.kind === kind || kind === "port" && ["input", "output"].includes(ref.kind) ||
      ref.kind === "port" && kind === node.kind) &&
    (occurrencePath === undefined || JSON.stringify(ref.occurrencePath || []) === JSON.stringify(occurrencePath || [])));
}

// Match only explicitly named signal intervals. Display labels and sanitized
// node IDs cannot establish a relationship to a bit or an escaped scalar.
export function findGraphNetEdges(graph, reference) {
  if (!graph || !reference) return [];
  const range = signalReference(graph, reference), selected = new Set(), logical = new Set();
  const edges = graph.edges || [], byId = new Map(edges.map(edge => [edge.id, edge]));
  for (const edge of edges) {
    if (matchesSyntheticBusTrunk(edge, reference)) return [edge];
    if (!(typeof reference === "string" && edge.net === reference) &&
        !(range && (spanMatchesRange(edge.signalSpan, range) || spanMatchesRange(edge.sourceSignalSpan, range)))) continue;
    selected.add(edge);
    // The entire carrier reaches the Split input. Its outgoing taps match
    // their own source ranges so unused bits do not select narrower branches.
    if (edge.busAdapterNodeId && edge.sourceBusNet) continue;
    for (const id of edge.logicalEdgeIds || [edge.id]) logical.add(id);
  }
  const mapping = graph.busProjection?.displayEdgeIds || {};
  for (const id of logical) if (Object.hasOwn(mapping, id)) {
    for (const displayId of mapping[id]) if (byId.has(displayId)) selected.add(byId.get(displayId));
  }
  return edges.filter(edge => selected.has(edge));
}

export function findGraphSyntheticBusTrunk(graph, reference) {
  if (!graph?.busProjection || typeof reference !== "string" || !reference.startsWith("bus-")) return null;
  return graphNetEdges(graph, reference).find(edge => matchesSyntheticBusTrunk(edge, reference)) || null;
}

function matchesSyntheticBusTrunk(edge, reference) {
  return edge.syntheticNet && edge.busAdapterNodeId && edge.net === reference;
}

export function resolveGraphSignalRange(graph, reference) {
  const resolved = signalReference(graph, reference);
  if (!resolved || resolved.left !== undefined) return resolved;
  let low = Infinity, high = -Infinity;
  const include = span => {
    if (span?.signalId !== resolved.signalId || !safeInterval(span.left, span.right)) return;
    low = Math.min(low, span.left, span.right); high = Math.max(high, span.left, span.right);
  };
  for (const edge of graph?.edges || []) include(edge.signalSpan);
  for (const list of [graph?.signalConnections?.drivers, graph?.signalConnections?.loads]) for (const record of list || []) include(record);
  if (!safeInterval(low, high) || high === low) return null;
  const { signalId } = resolved;
  const ranges = graph?.signalConnections?.signalRanges || {};
  const declaration = Object.hasOwn(ranges, signalId) ? ranges[signalId] : null;
  return declaration?.msb < declaration?.lsb
    ? { signalId, left: low, right: high }
    : { signalId, left: high, right: low };
}

export function normalizeSignalRange(reference) {
  const { signalId, left, right } = reference || {};
  return typeof signalId === "string" && signalId.length && safeInterval(left, right) ? { signalId, left, right } : null;
}

// Only an interval made entirely of omitted members requires a new view.
// The graph's canonical signal IDs distinguish escaped scalar lookalikes.
export function isHiddenOutputRange(graph, reference) {
  const hidden = graph?.hiddenOutputBits;
  if (!hidden || !reference) return false;
  const range = signalReference(graph, reference);
  if (!range || range.left === undefined || !Object.hasOwn(hidden, range.signalId)) return false;
  const low = Math.min(range.left, range.right), high = Math.max(range.left, range.right);
  const bits = hidden[range.signalId];
  if (low === high) return bits.includes(low);
  let count = 0;
  for (const bit of bits) if (bit >= low && bit <= high) count++;
  return count === high - low + 1;
}

function signalReference(graph, reference) {
  if (reference && typeof reference === "object") return normalizeSignalRange(reference);
  if (typeof reference !== "string") return null;
  const identities = new Set(Object.values(graph.signalConnections?.signalIds || {}));
  for (const edge of graph.edges || []) if (edge.signalSpan?.signalId) identities.add(edge.signalSpan.signalId);
  if (identities.has(reference)) return { signalId: reference };
  const selected = /^(.*)\[(-?\d+)(?::(-?\d+))?\]$/.exec(reference);
  if (!selected || !identities.has(selected[1])) return null;
  const left = Number(selected[2]), right = Number(selected[3] ?? selected[2]);
  return safeInterval(left, right) ? { signalId: selected[1], left, right } : null;
}

function safeInterval(left, right) {
  return Number.isSafeInteger(left) && Number.isSafeInteger(right) && Number.isSafeInteger(Math.abs(left - right) + 1);
}

function spanMatchesRange(span, range) {
  return span?.signalId === range.signalId && (range.left === undefined ||
    Math.max(Math.min(span.left, span.right), Math.min(range.left, range.right)) <=
    Math.min(Math.max(span.left, span.right), Math.max(range.left, range.right)));
}

// An absent occurrence retains the legacy module-definition lookup semantics.
export function occurrenceMatches(nodePath, refPath) {
  if (!Array.isArray(refPath) || refPath.length === 0) return true;
  return Array.isArray(nodePath) && nodePath.length === refPath.length &&
    nodePath.every((segment, index) => segment === refPath[index]);
}
