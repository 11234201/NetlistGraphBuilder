import { findGraphNetEdges, findGraphNodeByName, queryGraphSignalEdges, resolveGraphSignalRange } from "../domains/netlist/graph_object_refs.js";
import { findExpressionNode } from "../domains/netlist/expression_objects.js";
import { selectedSignalName } from "../search/signal_reference.js";

// Inactive modules do not have a graph when the search index is queried.
// Resolve escaped declarations again once the destination graph exists.
export function resolveSearchDeclaration(target, graph) {
  const ids = graph?.signalConnections?.signalIds;
  const key = target?.declaredName;
  if (!key || !Object.hasOwn(ids || {}, key)) return target;
  if (!target.signalRange) return ids[key] !== target.name ? { ...target, name: ids[key] } : target;
  if (target.signalRange.signalId === ids[key]) return target;
  const signalRange = { ...target.signalRange, signalId: ids[key] };
  return { ...target, name: selectedSignalName(signalRange), signalRange };
}

// Focused net roots need logical connections. A projected graph can omit
// routed wires or show only part of a bus, so check the source graph instead.
export function netFocusIssue(result, fullGraph) {
  const target = resolveSearchDeclaration(result.target, fullGraph);
  const { edges, partial } = queryGraphSignalEdges(fullGraph, target.signalRange || target.name);
  if (edges.length) return null;
  if (partial || !fullGraph) return `Connections for net ${result.label} could not be verified`;
  return `Net ${result.label} has no traceable connections`;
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
  const path = graph?.path;
  if (!path || target?.kind === "module" || path.searchKeys.has(JSON.stringify([target?.kind, target?.name]))) return true;
  if (target?.kind === "expression") return path.searchKeys.has(JSON.stringify(["cell", target.name]));
  if (target?.kind !== "net" || !graph.edges || !path.edgeIds) return false;
  // Trunks are shared by several branches. Only a source member on this
  // path proves a range belongs to it, including a folded producer name.
  const { members, range } = queryGraphSignalEdges(graph, target.signalRange || target.name);
  return members.some(edge => {
    if (edge.busAdapterNodeId) return false;
    if (!path.logicalEdgeIds) return path.edgeIds.has(edge.id);
    const ids = edge.logicalEdgeIds || [edge.id];
    if (!ids.some(id => path.logicalEdgeIds.has(id))) return false;
    return ids.length === 1 || ids.every(id => path.logicalEdgeIds.has(id)) || pathIncludesRange(graph, range);
  });
}

// An already bundled wire can include both on-path and off-path bits.
// Verify the requested interval against canonical names in the path index.
const pathSignals = new WeakMap();
function pathIncludesRange(graph, range) {
  const { path } = graph;
  if (!range || !path.nets?.size) return false;
  let cached = pathSignals.get(graph);
  if (!cached || cached.path !== path || cached.nets !== path.nets || cached.size !== path.nets.size) {
    const spans = new Map();
    for (const net of path.nets) {
      const span = resolveGraphSignalRange(graph, net);
      if (!span) continue;
      if (!spans.has(span.signalId)) spans.set(span.signalId, []);
      spans.get(span.signalId).push(span);
    }
    cached = { path, nets: path.nets, size: path.nets.size, spans };
    pathSignals.set(graph, cached);
  }
  const low = Math.min(range.left, range.right), high = Math.max(range.left, range.right);
  return Boolean(cached.spans.get(range.signalId)?.some(span =>
    Math.max(span.left, span.right) >= low && Math.min(span.left, span.right) <= high));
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
  if (!["cell", "expression", "net", "port"].includes(target.kind)) return false;
  return isSearchTargetPositioned(target, fullGraph);
}

/**
 * Resolve the only three search outcomes the application may perform.  A
 * target already represented by the positioned graph is merely located; a
 * cell, expression, net or port existing only in the full graph is promoted through Focused;
 * everything else is reported as unavailable instead of creating an
 * invisible selection.
 */
export function resolveSearchTargetAction(target, positionedGraph, fullGraph) {
  if (isSearchTargetPositioned(target, positionedGraph)) return "locate";
  if (shouldRevealSearchTarget(target, positionedGraph, fullGraph)) return "focus";
  return "unavailable";
}
