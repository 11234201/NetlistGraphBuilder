import { IdMap } from './id_map.js';
import { freezeRecord, checkCancelled } from './protocol.js';
import { validateP1 } from './validate_p1.js';
import { validateP2 } from './validate_p2.js';
import { connectedComponents } from './components.js';
import { isOrientationSnapshot } from './p1_orientation.js';
import { optimizeRanks } from './network_simplex.js';

export function assignLayers(input, { signal, observe } = {}) {
  validateP1(input);
  // Standalone replay can supply a mutable copy of a serialized P1 phase.
  // Isolate it before sharing records with the frozen proper graph.
  if (observe === false && !isOrientationSnapshot(input)) {
    checkCancelled(signal);
    input = freezeRecord(structuredClone(input));
  }
  const ranks = new IdMap(), evidence = [], previousProfile = [];
  const components = connectedComponents(input.nodes, input.edges);
  const componentByNode = new IdMap();
  for (const [index, ids] of components.entries()) for (const id of ids) componentByNode.set(id, index);
  const edgesByComponent = components.map(() => []);
  for (const edge of input.edges) edgesByComponent[componentByNode.get(edge.sourceNodeId)].push(edge);
  for (const [index, component] of components.entries()) {
    checkCancelled(signal);
    const edges = edgesByComponent[index];
    const result = optimizeRanks(component, edges, input.options, previousProfile, { signal, observe });
    evidence.push(result.evidence);
    for (const [id, rank] of result.ranks) {
      ranks.set(id, rank); previousProfile[rank] = (previousProfile[rank] ?? 0) + 1;
    }
  }
  // Proper graph reuses these records. P1 already froze their children.
  const nodes = input.nodes.map((node) => {
    const layered = { ...node, layer: ranks.get(node.id) };
    return observe === false ? Object.freeze(layered) : layered;
  });
  let layerCount = 0;
  for (const rank of ranks.values()) layerCount = Math.max(layerCount, rank + 1);
  const layers = Array.from({ length: layerCount },
    (_, index) => ({ index, nodeIds: [] }));
  for (const node of nodes) layers[node.layer].nodeIds.push(node.id);
  const result = { ...input, phase: 'p2', nodes, layers, phaseData: {
    optimal:evidence.every((component)=>component.optimal),
    objectiveWeightedSpan: evidence.reduce((sum, component) => sum + component.objectiveWeightedSpan, 0),
    components: evidence } };
  validateP2(result);
  return observe === false ? result : freezeRecord(result);
}
