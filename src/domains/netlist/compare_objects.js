import { findGraphNodeByName, findGraphSyntheticBusTrunk } from "./graph_object_refs.js";
import { expressionObjectId } from "./expression_objects.js";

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
  if (trunk) return counterpartGraph?.edges.find(edge => edge.syntheticNet && edge.id === trunk.id)?.net || null;
  return findGraphSyntheticBusTrunk(counterpartGraph, name) ? null : name;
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
