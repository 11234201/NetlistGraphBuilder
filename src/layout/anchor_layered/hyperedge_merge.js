import { IdMap } from './id_map.js';
import { freezeRecord, checkCancelled } from './protocol.js';
import { validateMergeInput, validateProperGraph } from './validate_proper.js';
import { mergeDummyLineage } from './proper_index.js';

const inverted = node => node.dummyRole === 'source_inverted' || node.dummyRole === 'target_inverted';

function commonNet(node, input, index) {
  const ids = node.lineage;
  // Array.map used to skip holes, which the subsequent Set saw as undefined.
  const at = i => i in ids ? input.logicalEdges[index.logicalSlot(ids[i])].physicalNetId : undefined;
  let net = at(0);
  for (let i = 1; i < ids.length; i++) {
    if (at(i) !== net) net = null;
  }
  return net;
}

function compatible(previous, current, nets) {
  if (previous?.kind !== 'long_edge' || current.kind !== 'long_edge') return false;
  const net = nets.get(previous.id);
  return net !== null && net === nets.get(current.id);
}

function portConnectivity(input, nodes, { portCount, portSlot }) {
  const parent = new Uint32Array(portCount), rank = new Uint8Array(portCount);
  for (let i = 0; i < portCount; i++) parent[i] = i;
  function root(id) {
    let i = portSlot(id);
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  }
  function union(a, b) {
    const left = root(a), right = root(b);
    if (left === right) return;
    if (rank[left] < rank[right]) parent[left] = right;
    else {
      parent[right] = left;
      if (rank[left] === rank[right]) rank[left]++;
    }
  }
  // Only an inverted port can own a same-layer segment. Track its opposite
  // endpoint so a later adjacent merge cannot consume the last owner.
  const opposite = new IdMap();
  function remember(id, other) {
    if (!inverted(nodes.get(id))) return;
    if (!opposite.has(id)) opposite.set(id, []);
    opposite.get(id).push(other);
  }
  for (const edge of input.edges) {
    union(edge.sourcePortId, edge.targetPortId);
    if (edge.segmentKind === 'inverted_port') {
      remember(edge.sourceNodeId, edge.targetNodeId);
      remember(edge.targetNodeId, edge.sourceNodeId);
    }
  }
  for (const node of input.nodes) if (node.kind === 'long_edge') union(node.ports[0].id, node.ports[1].id);
  return { root, opposite };
}

export function mergeHyperedgeDummies(input, { signal } = {}) {
  const index = validateMergeInput(input);
  if (input.nodes.length) checkCancelled(signal);
  const nodes = new IdMap(input.nodes.map((node) => [node.id, { ...node, ports: node.ports.map((port) => ({ ...port })) }]));
  const netByDummy = new IdMap(), lineageParts = new IdMap();
  for (const node of input.nodes) if (node.kind === 'long_edge') {
    netByDummy.set(node.id, commonNet(node, input, index));
    lineageParts.set(node.id, [node.lineage]);
  }
  let connectivity;
  const representatives = new IdMap(), portReplacements = new IdMap(), equivalences = [];
  function keepsOwner(current, previous) {
    const { opposite } = connectivity;
    if (inverted(previous) || !opposite.has(current.id)) return true;
    return opposite.get(current.id).every(id =>
      id !== current.id && inverted(nodes.get(representatives.get(id) ?? id)));
  }
  const layers = input.layers.map((layer) => {
    const ids = [];
    for (const id of layer.nodeIds) {
      checkCancelled(signal);
      const current = nodes.get(id), previous = nodes.get(ids.at(-1));
      // Build once, on the first possible pair. Until then no representative
      // has changed and the entire original connectivity is still available.
      const sameNet = compatible(previous, current, netByDummy);
      if (sameNet && !connectivity) connectivity = portConnectivity(input, nodes, index);
      if (sameNet && connectivity.root(previous.ports[0].id) === connectivity.root(current.ports[0].id)
          && keepsOwner(current, previous)) {
        representatives.set(id, previous.id);
        portReplacements.set(current.ports[0].id, previous.ports[0].id);
        portReplacements.set(current.ports[1].id, previous.ports[1].id);
        lineageParts.get(previous.id).push(current.lineage);
        if (previous.longEdgeSourcePortId !== current.longEdgeSourcePortId) previous.longEdgeSourcePortId = null;
        if (previous.longEdgeTargetPortId !== current.longEdgeTargetPortId) previous.longEdgeTargetPortId = null;
        equivalences.push({ consumedNodeId: id, producedNodeId: previous.id, logicalEdgeIds: current.lineage,
          consumedPortIds: current.ports.map((port) => port.id), producedPortIds: previous.ports.map((port) => port.id) });
        nodes.delete(id);
      } else ids.push(id);
    }
    ids.forEach((id, order) => {
      const node = nodes.get(id); node.order = order;
      if (node.kind === 'long_edge') {
        node.lineage = mergeDummyLineage(lineageParts.get(id));
        for (const port of node.ports) port.lineage = node.lineage;
      }
    });
    return { index: layer.index, nodeIds: ids };
  });
  const ports = new IdMap([...nodes.values()].flatMap((node) => node.ports.map((port) => [port.id, port])));
  const edges = input.edges.map((edge) => {
    const sourcePortId = portReplacements.get(edge.sourcePortId) ?? edge.sourcePortId;
    const targetPortId = portReplacements.get(edge.targetPortId) ?? edge.targetPortId;
    return { ...edge, sourcePortId, targetPortId, sourceNodeId: ports.get(sourcePortId).nodeId, targetNodeId: ports.get(targetPortId).nodeId };
  });
  const chains = input.chains.map((chain) => ({ ...chain,
    dummyNodeIds: chain.dummyNodeIds.map((id) => representatives.get(id) ?? id) }));
  const result = { ...input, phase: 'hyperedge_merge', nodes: [...nodes.values()], layers, edges, chains,
    mergeEquivalences: equivalences, phaseData: { mergedDummyCount: equivalences.length } };
  validateProperGraph(result);
  return freezeRecord(result);
}
