import { findGraphNetEdges, findGraphNodeByName, findGraphSyntheticBusTrunk, resolveGraphSignalRange } from "./graph_object_refs.js";
import { expressionObjectId } from "./expression_objects.js";
import { selectedSignalName } from "../../search/signal_reference.js";
import { signalEdgeLookup } from "./signal_edge_lookup.js";

export function findCompareNode(graph, kind, name, portKind = null) {
  if (kind === "cross-path") return findGraphNodeByName(graph, kind, name);
  if (kind === "wiring") {
    const node = findGraphNodeByName(graph, kind, name);
    return node?.busAdapter ? node : null;
  }
  return ["cell", "expression", "port", "hub"].includes(kind) ? findGraphNodeByName(graph, kind === "port" && portKind ? portKind : kind, name) : null;
}

export function getCompareNodeSelectionKind(node) {
  if (node?.hierarchyRootModuleName && node.objectRef) return "cross-path";
  if (node?.busAdapter) return "wiring";
  if (node?.kind === "hub") return "hub";
  return node?.kind === "cell" ? "cell" : "port";
}

export function getCompareNetCounterpartName(sourceGraph, counterpartGraph, name) {
  const trunk = findGraphSyntheticBusTrunk(sourceGraph, name);
  const range = trunk ? trunk.logicalSignalRange : resolveGraphSignalRange(sourceGraph, name);
  if (trunk) {
    const mapped = counterpartGraph && signalEdgeLookup(counterpartGraph).byId.get(trunk.id);
    const other = mapped?.syntheticNet ? mapped : null;
    if (!range) return other?.logicalSignalRange ? null : other?.net || null;
    const candidate = other?.logicalSignalRange;
    if (candidate?.signalId === range.signalId && candidate.left === range.left && candidate.right === range.right) return other.net;
  }
  if (!range) return findGraphSyntheticBusTrunk(counterpartGraph, name) ? null : name;
  // A shared spelling or adapter ID alone cannot establish that the other
  // module has these bits. Resolve a real carrier independently on that side.
  const declarations = sourceGraph?.signalConnections?.declarations;
  const root = Object.hasOwn(declarations || {}, range.signalId) && declarations[range.signalId].name;
  const ids = counterpartGraph?.signalConnections?.signalIds;
  const signalId = root && Object.hasOwn(ids || {}, root) ? ids[root] : range.signalId;
  const otherRange = { ...range, signalId };
  if (!findGraphNetEdges(counterpartGraph, otherRange).length) return null;
  const whole = resolveGraphSignalRange(counterpartGraph, signalId);
  return !trunk && name === range.signalId && whole?.left === range.left && whole.right === range.right
    ? signalId : selectedSignalName(otherRange);
}

export function getCompareNodeName(node) {
  if (!node) {
    return null;
  }
  if (node.hierarchyRootModuleName && node.objectRef) return node.id;
  if (node.kind === "hub") return node.ref?.localId || node.id;
  const expression = expressionObjectId(node);
  if (expression) return expression;
  return node.kind === "cell"
    ? node.ref?.instance || node.ref?.localId || node.label
    : node.ref?.name || node.ref?.localId || node.label;
}

export function compareSelectionId(graph, ref) {
  if (!ref) return null;
  if (ref.kind === "net") return "net:" + ref.localId;
  return findCompareNode(graph, ref.kind, ref.localId)?.id || null;
}
