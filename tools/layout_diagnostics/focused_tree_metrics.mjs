import { buildFocusedFaninTreeBlocks } from "../../src/layout/layered/focusedTreeBlocks.js";

const SHARED_SEPARATOR = "\u0000";

// Developer-only diagnostics; runtime ordering consumes membership alone.
export function summarizeFocusedFaninTreeBlocks(nodes, edges) {
  const decomposition = buildFocusedFaninTreeBlocks(nodes, edges);
  const hierarchy = buildFocusedFaninHierarchy(nodes, edges, decomposition);
  const nodeById = new Map((nodes || []).map((node) => [node.id, node]));
  const visualRanks = inferVisualRanks(decomposition.entries, nodeById);
  const groups = new Map();
  for (const entry of decomposition.entries) {
    const group = groups.get(entry.membershipKey) || [];
    group.push(entry.nodeId);
    groups.set(entry.membershipKey, group);
  }
  const levels = new Map();
  for (const entry of decomposition.entries) {
    const node = nodeById.get(entry.nodeId);
    if (!node) continue;
    const level = visualRanks.get(node.id);
    const layer = levels.get(level) || [];
    layer.push({ entry, node });
    levels.set(level, layer);
  }
  let intervalCount = 0;
  let fragmentedGroupCount = 0;
  let alternationCount = 0;
  const layerReports = [...levels].sort(([left], [right]) => left - right)
    .map(([level, layer]) => {
      layer.sort((left, right) => Number(left.node.y) - Number(right.node.y) ||
        compareIds(left.node.id, right.node.id));
      const intervals = new Map();
      let previousKey = null;
      for (const { entry } of layer) {
        if (entry.membershipKey !== previousKey) {
          intervals.set(entry.membershipKey, (intervals.get(entry.membershipKey) || 0) + 1);
          if (previousKey !== null) alternationCount += 1;
          previousKey = entry.membershipKey;
        }
      }
      const fragments = [...intervals.values()].filter((count) => count > 1).length;
      fragmentedGroupCount += fragments;
      intervalCount += [...intervals.values()].reduce((sum, count) => sum + count, 0);
      return Object.freeze({
        level,
        nodeCount: layer.length,
        groupCount: intervals.size,
        fragmentedGroupCount: fragments,
        intervalCount: [...intervals.values()].reduce((sum, count) => sum + count, 0)
      });
    });
  const parentChildErrors = [];
  let crossMembershipEdgeCount = 0;
  for (const edge of edges || []) {
    const source = decomposition.membershipByNodeId.get(edge.source);
    const target = decomposition.membershipByNodeId.get(edge.target);
    if (!source || !target) continue;
    if (source.membershipKey !== target.membershipKey) crossMembershipEdgeCount += 1;
    const sourceNode = nodeById.get(edge.source);
    const targetNode = nodeById.get(edge.target);
    if (sourceNode && targetNode) {
      parentChildErrors.push(Math.abs(centerY(sourceNode) - centerY(targetNode)));
    }
  }
  return Object.freeze({
    rootId: decomposition.rootId,
    branchRootIds: decomposition.branchRootIds,
    branchCount: decomposition.branchRootIds.length,
    assignedNodeCount: decomposition.entries.length,
    exclusiveNodeCount: decomposition.entries.filter((entry) => !entry.shared).length,
    sharedNodeCount: decomposition.entries.filter((entry) => entry.shared).length,
    membershipGroupCount: groups.size,
    fragmentedGroupCount,
    intervalCount,
    alternationCount,
    visualRankCount: levels.size,
    providerLevelsPresent: [...decomposition.entries].every(({ nodeId }) =>
      Number.isFinite(Number(nodeById.get(nodeId)?.level))),
    meanParentChildCenterError: round(mean(parentChildErrors)),
    crossMembershipEdgeCount,
    hierarchy,
    groups: Object.freeze([...groups].map(([membershipKey, nodeIds]) => Object.freeze({
      ownerIds: Object.freeze(membershipKey.split(SHARED_SEPARATOR)),
      nodeCount: nodeIds.length
    })).sort((left, right) => left.ownerIds.join(SHARED_SEPARATOR)
      .localeCompare(right.ownerIds.join(SHARED_SEPARATOR)))),
    levels: Object.freeze(layerReports)
  });
}

/** Build one deterministic arborescence inside every exclusive membership.
 * Reconvergent DAG nodes select their nearest downstream parent; shared nodes
 * remain outside the exclusive trees and are reported as explicit bridges. */
export function buildFocusedFaninHierarchy(nodes, edges, existingDecomposition = null) {
  const decomposition = existingDecomposition || buildFocusedFaninTreeBlocks(nodes, edges);
  const nodeById = new Map((nodes || []).map((node) => [node.id, node]));
  const outgoing = new Map();
  for (const edge of [...(edges || [])].sort(compareEdges)) {
    if (!decomposition.membershipByNodeId.has(edge.source) ||
        !decomposition.membershipByNodeId.has(edge.target)) continue;
    outgoing.set(edge.source, [...(outgoing.get(edge.source) || []), edge.target]);
  }
  const childrenByParent = new Map();
  for (const entry of decomposition.entries) {
    if (entry.shared || decomposition.branchRootIds.includes(entry.nodeId)) continue;
    const node = nodeById.get(entry.nodeId);
    const candidates = (outgoing.get(entry.nodeId) || [])
      .filter((targetId) => decomposition.membershipByNodeId.get(targetId)?.membershipKey ===
        entry.membershipKey)
      .map((targetId) => nodeById.get(targetId))
      .filter(Boolean)
      .sort((left, right) => {
        const leftDistance = Math.max(0, Number(left.level) - Number(node?.level));
        const rightDistance = Math.max(0, Number(right.level) - Number(node?.level));
        return leftDistance - rightDistance || compareIds(left.id, right.id);
      });
    const parent = candidates[0];
    if (!parent) continue;
    childrenByParent.set(parent.id, [...(childrenByParent.get(parent.id) || []), entry.nodeId]);
  }
  for (const children of childrenByParent.values()) {
    children.sort((leftId, rightId) => comparePlacedNodes(
      nodeById.get(leftId), nodeById.get(rightId)));
  }
  const branches = decomposition.branchRootIds.map((rootId) => {
    const visited = new Set();
    let leafCount = 0;
    let maximumDepth = 0;
    const visit = (nodeId, depth) => {
      if (visited.has(nodeId)) return;
      visited.add(nodeId);
      maximumDepth = Math.max(maximumDepth, depth);
      const children = childrenByParent.get(nodeId) || [];
      if (children.length === 0) leafCount += 1;
      for (const childId of children) visit(childId, depth + 1);
    };
    visit(rootId, 0);
    return Object.freeze({ rootId, nodeCount: visited.size, leafCount, maximumDepth });
  });
  const sharedGroups = new Map();
  for (const entry of decomposition.entries.filter((item) => item.shared)) {
    const group = sharedGroups.get(entry.membershipKey) || {
      ownerIds: entry.ownerIds,
      nodeIds: []
    };
    group.nodeIds.push(entry.nodeId);
    sharedGroups.set(entry.membershipKey, group);
  }
  return Object.freeze({
    branches: Object.freeze(branches),
    sharedGroups: Object.freeze([...sharedGroups.values()].map((group) => Object.freeze({
      ownerIds: group.ownerIds,
      nodeCount: group.nodeIds.length,
      nodeIds: Object.freeze(group.nodeIds.toSorted(compareIds))
    }))),
    childrenByParent: new Map([...childrenByParent].map(([parentId, children]) =>
      [parentId, Object.freeze([...children])]))
  });
}

function inferVisualRanks(entries, nodeById, tolerance = 2) {
  const ordered = entries.map(({ nodeId }) => nodeById.get(nodeId))
    .filter(Boolean)
    .toSorted((left, right) => Number(left.x) - Number(right.x) || compareIds(left.id, right.id));
  const result = new Map();
  let rank = -1;
  let anchor = null;
  for (const node of ordered) {
    const x = Number(node.x);
    if (anchor === null || Math.abs(x - anchor) > tolerance) {
      rank += 1;
      anchor = x;
    }
    result.set(node.id, rank);
  }
  return result;
}

function compareIds(left, right) {
  return String(left).localeCompare(String(right));
}

function compareEdges(left, right) {
  return compareIds(left.source, right.source) || compareIds(left.target, right.target) ||
    compareIds(left.id || "", right.id || "");
}

function comparePlacedNodes(left, right) {
  return Number(left.y) - Number(right.y) || compareIds(left.id, right.id);
}

function centerY(node) {
  return Number(node.y) + Number(node.height) / 2;
}

function mean(values) {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function round(value) {
  return Math.round(value * 1000) / 1000;
}
