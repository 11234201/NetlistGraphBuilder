import { IdMap } from './id_map.js';
import { CONTRACT_VERSION, PhaseError, compareIds, freezeRecord, checkCancelled } from './protocol.js';
import { jsonDigest } from './json_digest.js';
import { normalizePolicy } from './policy.js';
import { validateP0 } from './validate_p0.js';

const sideOrder = { NORTH: 0, EAST: 1, SOUTH: 2, WEST: 3 };
const coordinate = (port) => ['WEST', 'SOUTH'].includes(port.side)
  ? -(port.side === 'WEST' ? port.y : port.x) : port.side === 'EAST' ? port.y : port.x;

// The endpoint index belongs only to conversion. Release it before grouping
// physical nets and building the independent validation indexes.
function canonicalEdges(nodes, edges) {
  const ports = new IdMap();
  for (const node of nodes) for (const port of node.ports) ports.set(port.id, port);
  return edges.map((edge) => ({ id: edge.id, logicalEdgeId: edge.id,
    physicalNetId: edge.physicalNetId, sourcePortId: edge.sourcePortId, targetPortId: edge.targetPortId,
    originalSourcePortId: edge.sourcePortId, originalTargetPortId: edge.targetPortId,
    sourceNodeId: ports.get(edge.sourcePortId)?.nodeId, targetNodeId: ports.get(edge.targetPortId)?.nodeId,
    minimumLength: edge.minimumLength ?? 1, weight: edge.weight ?? 1, thickness: edge.thickness ?? 1,
    directionPriority: edge.directionPriority ?? 0, reversed: false,
    lineage: [edge.id] }));
}

export function createCanonicalGraph(input, policy = {}, { signal } = {}) {
  checkCancelled(signal);
  if (!Array.isArray(input?.nodes) || !Array.isArray(input?.edges)) throw new PhaseError('p0', 'invalid-graph');
  const options = normalizePolicy(policy);
  const nodes = input.nodes.map((node) => {
    if (typeof node.id !== 'string') throw new PhaseError('p0', 'invalid-node-id');
    const constraint = node.portConstraints ?? options.portConstraints;
    if (!['FIXED_POS', 'FIXED_ORDER'].includes(constraint)) {
      throw new PhaseError('p0', 'unsupported-port-constraints', [node.id]);
    }
    if (!Array.isArray(node.ports)) throw new PhaseError('p0', 'missing-ports', [node.id]);
    const ports = node.ports.map((port) => ({ id: port.id, nodeId: node.id,
      side: port.side, declaredOrder: port.order ?? null,
      x: port.x, y: port.y, width: port.width ?? 0, height: port.height ?? 0,
      ...(port.borderOffset === undefined ? {} : { borderOffset: port.borderOffset }),
      anchor: { x: port.anchor?.x ?? (port.width ?? 0) / 2,
        y: port.anchor?.y ?? (port.height ?? 0) / 2 } }));
    for (const port of ports) {
      if (typeof port.id !== 'string' || (port.declaredOrder !== null
        && !Number.isSafeInteger(port.declaredOrder))) throw new PhaseError('p0', 'invalid-port-order', [port.id]);
    }
    const orderKey = port => constraint === 'FIXED_ORDER'
      ? (port.declaredOrder ?? coordinate(port))
      : coordinate(port);
    ports.sort((a, b) => sideOrder[a.side] - sideOrder[b.side]
      || orderKey(a) - orderKey(b) || coordinate(a) - coordinate(b) || compareIds(a.id, b.id));
    ports.forEach((port, order) => { port.order = order; });
    return { id: node.id, kind: node.kind ?? 'normal', displayName: node.displayName ?? node.id,
      width: node.width, height: node.height, portConstraints: constraint,
      ...(node.nodeSpacing === undefined ? {} : { nodeSpacing: { vertical: node.nodeSpacing?.vertical } }),
      margins: { top: node.margins?.top ?? 0, right: node.margins?.right ?? 0,
        bottom: node.margins?.bottom ?? 0, left: node.margins?.left ?? 0 }, ports };
  }).sort((a, b) => compareIds(a.id, b.id));
  const chains = input.orderChains;
  if (chains !== undefined && !Array.isArray(chains)) throw new PhaseError('p0', 'invalid-order-chain');
  let orderChains = [];
  if (chains?.length) {
    const available = new Set();
    for (const node of nodes) available.add(node.id);
    orderChains = chains.map((chain) => {
      if (!Array.isArray(chain) || chain.length < 2) throw new PhaseError('p0', 'invalid-order-chain');
      for (const id of chain) {
        if (typeof id !== 'string' || !available.delete(id)) throw new PhaseError('p0', 'invalid-order-chain', [id]);
      }
      return [...chain];
    }).sort((a, b) => compareIds(a[0], b[0]));
  }
  const edges = canonicalEdges(nodes, input.edges).sort((a, b) => compareIds(a.id, b.id));
  const selfLoops = [], physicalNets = [], byNet = new IdMap();
  // Keep the combined ID order for net membership while compacting the
  // private sorted array. The write cursor never passes the read cursor.
  let count = 0;
  for (const edge of edges) {
    if (edge.sourceNodeId === edge.targetNodeId) selfLoops.push(edge);
    else edges[count++] = edge;
    let group = byNet.get(edge.physicalNetId);
    if (!group) {
      group = [];
      byNet.set(edge.physicalNetId, group);
      physicalNets.push({ id: edge.physicalNetId, edgeIds: group });
    }
    group.push(edge.id);
  }
  edges.length = count;
  physicalNets.sort((a, b) => compareIds(a.id, b.id));
  const canonical = { contractVersion: CONTRACT_VERSION, nodes, edges, selfLoops,
    ...(orderChains.length ? { orderChains } : {}), physicalNets, options };
  validateP0(canonical);
  return freezeRecord({ ...canonical, phase: 'p0', inputDigest: jsonDigest(canonical),
    phaseData: {} });
}
