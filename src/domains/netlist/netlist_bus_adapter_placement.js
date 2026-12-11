import { DEFAULT_LAYOUT_PROVIDER_ID } from "../../layout/providerDefaults.js";
import { getConnectionPoint, getPort } from "../../layout/nodeGeometry.js";
import { normalizeNodeOverrides, normalizeNodePosition, normalizeNodePositionOverrides } from "../../layout/nodeOverrides.js";
import { nodeBox } from "../../layout/orthogonalRouting.js";
import { applyPositionedOverrides, getNodeOverrideGeometry } from "../../layout/positionedRouting.js";
import { createNodeSpatialIndex } from "../../layout/spatialIndex.js";

const JOIN_TERMINAL_GAP = 18;
const JOIN_BODY_CLEARANCE = 2;
const MAXIMUM_JOIN_REROUTE_EDGES = 64;

/** Place a Join beside its measured consumer pin when the shared router can retain legal geometry. */
export function placeNetlistBusJoins(graph, options = {}) {
  if (!graph) return graph;
  const { initial, layoutPolicy } = options;
  const nodePositions = normalizeNodePositionOverrides(options.nodePositions);
  const nodeSizes = normalizeNodeOverrides(options.nodeSizes);
  const apply = positions => applyPositionedOverrides(graph, { ...options, nodePositions: positions, nodeSizes });
  if ((!initial && !nodePositions.size && !nodeSizes.size) || graph.layoutStatus !== "routed" ||
      ![DEFAULT_LAYOUT_PROVIDER_ID, "elk-layered"].includes(graph.layoutProvider) ||
      !graph.busProjection) return apply(nodePositions);

  const ordered = graph.nodes.filter(node => node.gateKind === "join" && node.busAdapter &&
    !nodePositions.has(node.id) && (initial || nodePositions.has(node.busAdapter.nodeId) ||
      nodeSizes.has(node.busAdapter.nodeId) || nodeSizes.has(node.id)))
    .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  if (ordered.length === 0) return apply(nodePositions);
  const targets = new Map(graph.edges.map(edge => [edge.id, edge]));
  const pitch = layoutPolicy?.spacing?.cellPinPitch;
  const nodes = graph.nodes.map(node => {
    const position = nodePositions.get(node.id), size = nodeSizes.get(node.id);
    return position || size ? getNodeOverrideGeometry(node, position, size, pitch) : node;
  });
  const byId = new Map(nodes.map(node => [node.id, node]));
  const index = createNodeSpatialIndex(nodes);
  const candidatePositions = new Map(nodePositions);
  let incidentEdgeCount = 0;
  for (const join of ordered) {
    // Every moved Join invalidates its incoming taps and outgoing trunk.
    // Leave remaining local work available for other Joins when one cannot fit.
    const incidentEdges = join.busAdapter.taps.length + 1;
    if (incidentEdgeCount + incidentEdges > MAXIMUM_JOIN_REROUTE_EDGES) continue;
    const trunk = targets.get(`${join.id}:trunk`);
    const target = byId.get(trunk?.target);
    if (!target || trunk.source !== join.id || target.id !== join.busAdapter.nodeId) continue;
    const current = byId.get(join.id);
    const candidatePosition = candidateJoinPosition(current, target, trunk);
    if (!candidatePosition) continue;
    const position = normalizeNodePosition(candidatePosition);
    // An automatic artifact restored for a legacy camera retains its Join
    // decisions during override replay. Explicit positions bypass this list.
    if (options.legacyJoinPlacement && (position.x < 0 || position.y < 0)) continue;
    const candidate = { ...current, ...position };
    const box = nodeBox(candidate, JOIN_BODY_CLEARANCE);
    if (index.query(box).some(node => node.id !== join.id && intersects(nodeBox(node), box))) continue;
    candidatePositions.set(join.id, position);
    index.insertNode(candidate);
    incidentEdgeCount += incidentEdges;
  }
  if (candidatePositions.size === nodePositions.size) return apply(nodePositions);
  options.signal?.throwIfAborted();
  const candidate = applyPositionedOverrides(graph, { ...options, nodePositions: candidatePositions, nodeSizes,
    validate: true, expandNetGroups: initial ? false : options.expandNetGroups,
    maximumRerouteEdges: MAXIMUM_JOIN_REROUTE_EDGES });
  if (candidate?.layoutStatus !== "routed") return apply(nodePositions);
  if (!initial) return candidate;
  const { hasPositionOverrides, ...automatic } = candidate;
  return automatic;
}

function candidateJoinPosition(join, target, trunk) {
  const port = getPort(target, trunk.targetPin, "target");
  if (!port) return null;
  const source = getConnectionPoint(join, trunk.sourcePin, "source");
  const end = getConnectionPoint(target, trunk.targetPin, "target");
  const vertical = port.side === "top" || port.side === "bottom";
  if (port.side !== "left" && !vertical) return null;
  const dx = vertical ? JOIN_TERMINAL_GAP / 2 : JOIN_TERMINAL_GAP;
  const dy = vertical ? (JOIN_TERMINAL_GAP + join.height / 2) * (port.side === "top" ? -1 : 1) : 0;
  const approachGap = port.side === "top" ? end.y - source.y
    : port.side === "bottom" ? source.y - end.y : end.x - source.x;
  if (approachGap > 0 && Math.abs(source.x - end.x) + Math.abs(source.y - end.y) <= dx + Math.abs(dy)) return null;
  return { x: join.x + (end.x - source.x) - dx, y: join.y + (end.y - source.y) + dy };
}

function intersects(a, b) {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}
