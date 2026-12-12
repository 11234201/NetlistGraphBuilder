import { PhaseError } from './protocol.js';

export function validateProperGraph(graph) {
  const fail = (code, ids = []) => { throw new PhaseError('proper', code, ids); };
  const nodes = new Map(), ports = new Map(), edges = new Map();
  // Keep the marks local to this validation. A caller may resubmit a modified
  // graph or a shallowly frozen snapshot with mutable descendants.
  const layerMembers = new Uint8Array(graph.nodes.length);
  const usedDummies = new Uint8Array(graph.nodes.length);
  let members = 0, uncoveredDummies = 0;
  for (let i = 0; i < graph.nodes.length; i++) {
    const node = graph.nodes[i];
    if (nodes.has(node.id)) fail('duplicate-node', [node.id]);
    nodes.set(node.id, i);
    if (node.kind === 'long_edge') uncoveredDummies++;
    for (const port of node.ports) {
      if (ports.has(port.id) || port.nodeId !== node.id) fail('invalid-port', [port.id]);
      ports.set(port.id, node);
    }
  }
  for (const layer of graph.layers) for (const id of layer.nodeIds) {
    const index = nodes.get(id);
    if (index === undefined || layerMembers[index] || graph.nodes[index].layer !== layer.index) fail('invalid-layer-member', [id]);
    layerMembers[index] = 1;
    members++;
  }
  if (members !== nodes.size) fail('missing-layer-member');
  for (let i = 0; i < graph.edges.length; i++) {
    const edge = graph.edges[i];
    if (edges.has(edge.id)) fail('duplicate-segment', [edge.id]);
    edges.set(edge.id, i);
    const source = ports.get(edge.sourcePortId), target = ports.get(edge.targetPortId);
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
  const logical = new Map();
  for (const edge of graph.logicalEdges) {
    if (logical.has(edge.id)) fail('duplicate-logical-edge', [edge.id]);
    logical.set(edge.id, edge);
  }
  const usedEdges = new Uint8Array(graph.edges.length);
  let uncoveredEdges = edges.size;
  for (const chain of graph.chains) {
    const original = logical.get(chain.logicalEdgeId);
    if (!original || chain.segmentIds.length !== chain.dummyNodeIds.length + 1) {
      fail('invalid-chain', [chain.logicalEdgeId]);
    }
    logical.delete(original.id);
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
          || !dummy.lineage.includes(original.id)
          || edge.targetPortId !== dummy.ports[0].id) fail('broken-dummy-chain', [original.id]);
        if (!usedDummies[dummyIndex]) {
          usedDummies[dummyIndex] = 1;
          uncoveredDummies--;
        }
        currentPortId = dummy.ports[1].id;
      } else if (edge.targetPortId !== original.targetPortId) fail('broken-chain-target', [original.id]);
    }
  }
  if (uncoveredEdges || logical.size || uncoveredDummies) fail('uncovered-lineage');
  return graph;
}
