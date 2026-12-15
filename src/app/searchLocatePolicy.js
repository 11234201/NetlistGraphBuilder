import { findGraphNetEdges, findGraphNodeByName } from "../domains/netlist/graph_object_refs.js";
import { findExpressionNode } from "../domains/netlist/expression_objects.js";

// Inactive modules do not have a graph when the search index is queried.
// Resolve escaped declarations again once the destination graph exists.
export function resolveSearchDeclaration(target, graph) {
  const ids = graph?.signalConnections?.signalIds;
  const key = target?.declaredName;
  return key && Object.hasOwn(ids || {}, key) && ids[key] !== target.name
    ? { ...target, name: ids[key] } : target;
}

/**
 * Search activation is allowed to change the visible query only when the
 * target is not already present in the positioned canvas graph.  Keep this
 * decision independent from DOM/rendering so Single and future Compare
 * handlers can share the same rule.
 */
export function isSearchTargetPositioned(target, graph) {
  if (!target || !graph) return false;
  if (target.kind === "expression") return Boolean(findExpressionNode(graph, target.name));
  if (target.kind === "net") {
    return Boolean(target.name) && (
      findGraphNetEdges(graph, target.signalRange || target.name).length > 0 ||
      (graph.nodes || []).some((node) => isNetNode(node) && nodeLocalName(node) === target.name)
    );
  }
  if (target.kind === "cell") {
    return Boolean(target.name) && (graph.nodes || []).some((node) =>
      node.kind === "cell" && nodeLocalName(node) === target.name
    );
  }
  if (target.kind === "port") {
    const preferredKind = target.direction === "output" ? "output" : "input";
    return Boolean(target.name) && Boolean(findGraphNodeByName(graph, preferredKind, target.name));
  }
  return false;
}

export function findSearchTargetNode(target, graph) {
  if (!target || !graph) return null;
  if (target.kind === "expression") return findExpressionNode(graph, target.name);
  if (target.kind === "cell") {
    return (graph.nodes || []).find((node) =>
      node.kind === "cell" && nodeLocalName(node) === target.name
    ) || null;
  }
  if (target.kind === "port") {
    const preferredKind = target.direction === "output" ? "output" : "input";
    return findGraphNodeByName(graph, preferredKind, target.name) || findGraphNodeByName(graph, "port", target.name);
  }
  return null;
}

export function isSearchTargetInPath(target, graph) {
  return !graph?.path || target?.kind === "module" || graph.path.searchKeys.has(JSON.stringify([target?.kind, target?.name])) ||
    target?.kind === "expression" && graph.path.searchKeys.has(JSON.stringify(["cell", target.name]));
}

function isNetNode(node) {
  return node?.kind === "hub" || node?.kind === "net";
}

function nodeLocalName(node) {
  return node?.ref?.instance || node?.ref?.localId || node?.ref?.name ||
    (typeof node?.id === "string" ? node.id.replace(/^(?:cell|hub|net|input|output):/, "") : null) ||
    node?.label || null;
}

export function shouldRevealSearchTarget(target, positionedGraph, fullGraph) {
  if (!target || !fullGraph || isSearchTargetPositioned(target, positionedGraph)) return false;
  if (!["cell", "expression", "net"].includes(target.kind)) return false;
  return isSearchTargetPositioned(target, fullGraph);
}

/**
 * Resolve the only three search outcomes the application may perform.  A
 * target already represented by the positioned graph is merely located; a
 * cell/net that exists only in the full graph is promoted through Focused;
 * everything else is reported as unavailable instead of creating an
 * invisible selection.
 */
export function resolveSearchTargetAction(target, positionedGraph, fullGraph) {
  if (isSearchTargetPositioned(target, positionedGraph)) return "locate";
  if (shouldRevealSearchTarget(target, positionedGraph, fullGraph)) return "focus";
  return "unavailable";
}
