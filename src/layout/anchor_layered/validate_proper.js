import { PhaseError } from './protocol.js';
import { ProperIndex, addNodeSlot, addSegmentSlot, hasDummyLineage } from './proper_index.js';
import { recordRoutingSlots } from './routing_nodes.js';
import { addPortSlot } from './port_index.js';

// Ordering and placement replace node records while sharing segment arrays.
// Their identity is a lookup hint only. Every ID and invariant is rechecked.
const indexesBySegments = new WeakMap();
const inverted = role => role === 'source_inverted' || role === 'target_inverted';

const sweepPass = Symbol();

function readOnly(slots) {
  return Object.freeze({ size: slots.size, get: id => slots.get(id), has: id => slots.has(id) });
}

// Keep the same measured validation call. Do not fetch an old table by
// segment identity after validation, or publish a writable handle to it.
export function validateSweepInput(graph) {
  return validateProperGraph(graph, undefined, sweepPass);
}

export function validateProperGraph(graph, previousSegments, pass = null) {
  const { nodes, ports } = checkedIndexes(graph, previousSegments);
  recordRoutingSlots(graph, nodes);
  if (pass === sweepPass) return Object.freeze({ byId: readOnly(nodes), ports: readOnly(ports) });
  return graph;
}

// Expose lookup operations only, and only after checking this submission.
// The merge pass must never treat an old segment array as proof of validity.
export function validateMergeInput(graph) {
  const { nodes, ports, portCount, logical } = checkedIndexes(graph);
  return { portCount, nodeSlot: id => nodes.get(id), portSlot(id) {
    const slot = ports.get(id);
    if (slot === undefined) throw new PhaseError('proper', 'invalid-port', [id]);
    return slot;
  }, logicalSlot: id => logical.get(id) };
}

function checkedIndexes(graph, previousSegments) {
  const fail = (code, ids = []) => { throw new PhaseError('proper', code, ids); };
  // Avoid invoking an edge getter ahead of node and layer diagnostics.
  const key = Object.getOwnPropertyDescriptor(graph, 'edges')?.value;
  const previous = indexesBySegments.get(key) ?? indexesBySegments.get(previousSegments);
  const nodeIds = new ProperIndex(previous?.nodes, addNodeSlot), portIds = new ProperIndex(previous?.ports, addPortSlot);
  // Keep the marks local to this validation. A caller may resubmit a modified
  // graph or a shallowly frozen snapshot with mutable descendants.
  // 0 = unseen, 1 = assigned to a layer, 2 = covered by a dummy chain.
  const marks = new Uint8Array(graph.nodes.length);
  const portOwners = [];
  let members = 0, uncoveredDummies = 0;
  for (let i = 0; i < graph.nodes.length; i++) {
    const node = graph.nodes[i];
    if (nodeIds.has(node.id)) fail('duplicate-node', [node.id]);
    nodeIds.append(node.id);
    if (node.kind === 'long_edge') uncoveredDummies++;
    for (const port of node.ports) {
      if (portIds.has(port.id) || port.nodeId !== node.id) fail('invalid-port', [port.id]);
      portIds.append(port.id);
      portOwners.push(node);
    }
  }
  const nodes = nodeIds.finish(), ports = portIds.finish();
  for (const layer of graph.layers) for (const id of layer.nodeIds) {
    const index = nodes.get(id);
    if (index === undefined || marks[index] || graph.nodes[index].layer !== layer.index) fail('invalid-layer-member', [id]);
    marks[index] = 1;
    members++;
  }
  if (members !== nodes.size) fail('missing-layer-member');
  const segmentIds = new ProperIndex(previous?.edges, addSegmentSlot);
  for (let i = 0; i < graph.edges.length; i++) {
    const edge = graph.edges[i];
    if (segmentIds.has(edge.id)) fail('duplicate-segment', [edge.id]);
    segmentIds.append(edge.id);
    const source = portOwners[ports.get(edge.sourcePortId)], target = portOwners[ports.get(edge.targetPortId)];
    if (!source || !target || source.id !== edge.sourceNodeId || target.id !== edge.targetNodeId) {
      fail('invalid-endpoint', [edge.id]);
    }
    const span = target.layer - source.layer;
    if (span !== (edge.segmentKind === 'inverted_port' ? 0 : 1)) fail('invalid-span', [edge.id]);
    if (span === 0 && !inverted(source.dummyRole) && !inverted(target.dummyRole)) {
      fail('unowned-in-layer-segment', [edge.id]);
    }
  }
  const edges = segmentIds.finish();
  const logicalIds = new ProperIndex(previous?.logical), originals = [];
  for (const edge of graph.logicalEdges) {
    if (logicalIds.has(edge.id)) fail('duplicate-logical-edge', [edge.id]);
    logicalIds.append(edge.id);
    originals.push(edge);
  }
  const logical = logicalIds.finish();
  const usedEdges = new Uint8Array(Math.ceil(graph.edges.length / 8));
  let uncoveredEdges = edges.size, uncoveredLogical = logical.size;
  for (const chain of graph.chains) {
    const original = originals[logical.get(chain.logicalEdgeId)];
    if (!original || chain.segmentIds.length !== chain.dummyNodeIds.length + 1) {
      fail('invalid-chain', [chain.logicalEdgeId]);
    }
    const slot = logical.get(original.id);
    if (originals[slot]) {
      originals[slot] = undefined;
      uncoveredLogical--;
    }
    let currentPortId = original.sourcePortId;
    for (let index = 0; index < chain.segmentIds.length; index++) {
      const segment = edges.get(chain.segmentIds[index]);
      const edge = graph.edges[segment];
      const byte = segment >>> 3, mask = 1 << (segment & 7);
      if (!edge || (usedEdges[byte] & mask) || edge.sourcePortId !== currentPortId
        || edge.logicalEdgeId !== original.id || edge.physicalNetId !== original.physicalNetId
        || edge.reversed !== original.reversed || edge.originalSourcePortId !== original.originalSourcePortId
        || edge.originalTargetPortId !== original.originalTargetPortId
        || edge.lineage.length !== 1 || edge.lineage[0] !== original.id) fail('broken-lineage', [chain.logicalEdgeId]);
      usedEdges[byte] |= mask;
      uncoveredEdges--;
      if (index < chain.dummyNodeIds.length) {
        const dummyIndex = nodes.get(chain.dummyNodeIds[index]);
        const dummy = graph.nodes[dummyIndex];
        if (!dummy || dummy.kind !== 'long_edge'
          || !hasDummyLineage(dummy.lineage, original.id)
          || edge.targetPortId !== dummy.ports[0].id) fail('broken-dummy-chain', [original.id]);
        if (marks[dummyIndex] !== 2) {
          marks[dummyIndex] = 2;
          uncoveredDummies--;
        }
        currentPortId = dummy.ports[1].id;
      } else if (edge.targetPortId !== original.targetPortId) fail('broken-chain-target', [original.id]);
    }
  }
  if (uncoveredEdges || uncoveredLogical || uncoveredDummies) fail('uncovered-lineage');
  // An ID accessor can change between the duplicate check and insertion,
  // overwriting an earlier slot. Only dense ordinal sequences are reusable.
  const indexes = { nodes, ports, portCount: portIds.count, edges, logical };
  if (Array.isArray(key) && nodeIds.count === nodes.size && portIds.count === ports.size
    && segmentIds.count === edges.size && logicalIds.count === logical.size) {
    indexesBySegments.set(key, indexes);
  }
  return indexes;
}
