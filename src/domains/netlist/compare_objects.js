import { findGraphNodeByName } from "./graph_object_refs.js";

export function findCompareNode(graph, kind, name, portKind = null) {
  return ["cell", "port"].includes(kind) ? findGraphNodeByName(graph, kind === "port" && portKind ? portKind : kind, name) : null;
}

export function getCompareNodeName(node) {
  if (!node) {
    return null;
  }
  return node.kind === "cell"
    ? node.ref?.instance || node.ref?.localId || node.label
    : node.ref?.name || node.ref?.localId || node.label;
}

export function compareSelectionId(graph, ref) {
  if (!ref) return null;
  if (ref.kind === "net") return "net:" + ref.localId;
  return findCompareNode(graph, ref.kind, ref.localId)?.id || null;
}
