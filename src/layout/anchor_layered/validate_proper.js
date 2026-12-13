import { PhaseError } from './protocol.js';
import { ProperIndex, hasDummyLineage } from './proper_index.js';

// Ordering and placement replace node records while sharing segment arrays.
// Their identity is a lookup hint only. Every ID and invariant is rechecked.
const indexesBySegments = new WeakMap();

export function validateProperGraph(graph) {
  const fail = (code, ids = []) => { throw new PhaseError('proper', code, ids); };
  // Avoid invoking an edge getter ahead of node and layer diagnostics.
  const key = Object.getOwnPropertyDescriptor(graph, 'edges')?.value;
  const previous = indexesBySegments.get(key);
  const nodeIds = new ProperIndex(previous?.nodes), portIds = new ProperIndex(previous?.ports);
  const portOwners = [];
  // Keep the marks local to this validation. A caller may resubmit a modified
  // graph or a shallowly frozen snapshot with mutable descendants.
  const layerMembers = new Uint8Array(graph.nodes.length);
  const usedDummies = new Uint8Array(graph.nodes.length);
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
    if (index === undefined || layerMembers[index] || graph.nodes[index].layer !== layer.index) fail('invalid-layer-member', [id]);
    layerMembers[index] = 1;
    members++;
  }
  if (members !== nodes.size) fail('missing-layer-member');
  const segmentIds = new ProperIndex(previous?.edges);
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
    if (span === 0 && ![source, target].some((node) =>
      ['source_inverted', 'target_inverted'].includes(node.dummyRole))) {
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
  const usedEdges = new Uint8Array(graph.edges.length);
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
      if (!edge || usedEdges[segment] || edge.sourcePortId !== currentPortId
        || edge.logicalEdgeId !== original.id || edge.physicalNetId !== original.physicalNetId
        || edge.reversed !== original.reversed || edge.originalSourcePortId !== original.originalSourcePortId
        || edge.originalTargetPortId !== original.originalTargetPortId
        || edge.lineage.length !== 1 || edge.lineage[0] !== original.id) fail('broken-lineage', [chain.logicalEdgeId]);
      usedEdges[segment] = 1;
      uncoveredEdges--;
      if (index < chain.dummyNodeIds.length) {
        const dummyIndex = nodes.get(chain.dummyNodeIds[index]);
        const dummy = graph.nodes[dummyIndex];
        if (!dummy || dummy.kind !== 'long_edge'
          || !hasDummyLineage(dummy.lineage, original.id)
          || edge.targetPortId !== dummy.ports[0].id) fail('broken-dummy-chain', [original.id]);
        if (!usedDummies[dummyIndex]) {
          usedDummies[dummyIndex] = 1;
          uncoveredDummies--;
        }
        currentPortId = dummy.ports[1].id;
      } else if (edge.targetPortId !== original.targetPortId) fail('broken-chain-target', [original.id]);
    }
  }
  if (uncoveredEdges || uncoveredLogical || uncoveredDummies) fail('uncovered-lineage');
  // An ID accessor can change between the duplicate check and insertion,
  // overwriting an earlier slot. Only dense ordinal sequences are reusable.
  if (Array.isArray(key) && nodeIds.count === nodes.size && portIds.count === ports.size
    && segmentIds.count === edges.size && logicalIds.count === logical.size) {
    indexesBySegments.set(key, { nodes, ports, edges, logical });
  }
  return graph;
}
