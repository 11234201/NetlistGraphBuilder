import { IdMap } from './id_map.js';
import { PhaseError } from './protocol.js';

const endpoints = [['source', 'sourcePortId'], ['target', 'targetPortId']];

// Declared pins stay shared. Only original ports participate in lookup,
// never a virtual ID just generated for a preceding logical edge.
export function splitImplicitEndpoints(input) {
  const sourceNodes = input.nodes;
  const owner = new IdMap(), destinations = new IdMap();
  let nodes = sourceNodes;
  for (let index = 0; index < sourceNodes.length; index++) {
    const node = sourceNodes[index];
    const source = `${node.id}::virtual:source`, target = `${node.id}::virtual:target`;
    let ports;
    for (let i = 0; i < node.ports.length; i++) {
      const port = node.ports[i];
      if (port === undefined && !(i in node.ports)) {
        ports ??= node.ports.slice(0, i); // The original filter skipped holes.
        continue;
      }
      const role = port.id === source ? 'source' : port.id === target ? 'target' : null;
      if (role) {
        ports ??= node.ports.slice(0, i);
        owner.set(port.id, { nodeId: node.id, role, port });
      } else {
        ports?.push(port);
        owner.set(port.id, null); // Declared, distinct from an absent key.
      }
    }
    if (ports) {
      if (nodes === sourceNodes) nodes = sourceNodes.slice();
      nodes[index] = { ...node, ports };
    }
    // Both original maps chose the last duplicate. P0 owns that diagnostic.
    if (ports || destinations.has(node.id)) destinations.set(node.id, index);
  }
  const sourceEdges = input.edges;
  let edges = sourceEdges;
  for (let index = 0; index < sourceEdges.length; index++) {
    const edge = sourceEdges[index];
    let copy;
    for (const [role, field] of endpoints) {
      const endpoint = owner.get(edge[field]);
      if (endpoint === undefined) throw new PhaseError('adapter', 'missing-endpoint-port', [edge.id]);
      if (endpoint?.role !== role) continue;
      const id = `virtual:${JSON.stringify([endpoint.nodeId, role, edge.id])}`;
      const slot = destinations.get(endpoint.nodeId);
      if (nodes[slot] === sourceNodes[slot]) {
        nodes[slot] = { ...sourceNodes[slot], ports: sourceNodes[slot].ports.slice() };
      }
      nodes[slot].ports.push({ ...endpoint.port, id });
      copy ??= { ...edge };
      copy[field] = id;
    }
    if (copy) {
      if (edges === sourceEdges) edges = sourceEdges.slice();
      edges[index] = copy;
    }
  }
  return { ...input, nodes, edges };
}
