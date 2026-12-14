import { compareIds, freezeRecord, checkCancelled } from './protocol.js';
import { validateP2 } from './validate_p2.js';
import { validateProperGraph } from './validate_proper.js';
import { IdMap } from './id_map.js';

const snapshots = new WeakSet();
const privateExpansions = new WeakSet();
export function isProperSnapshot(graph) {
  return snapshots.has(graph);
}

// Only the unobserved layout pipeline consumes these snapshots. A public
// expansion still produces all evidence, even when called with observe:false.
export function isPrivateExpansion(graph) {
  return privateExpansions.has(graph);
}

// Prove the data inherited from before expansion. A shallow freeze or a
// frozen accessor is insufficient. Newly generated records are private.
function immutable(value, ancestors = new Set()) {
  if (value === null || typeof value !== 'object') return typeof value !== 'function';
  if (!Object.isFrozen(value) || ancestors.has(value)) return false;
  const array = Array.isArray(value);
  const prototype = Object.getPrototypeOf(value);
  if (array ? prototype !== Array.prototype : prototype !== null && prototype !== Object.prototype) return false;
  ancestors.add(value);
  // Hidden coordinates and extra array properties can also be accessors.
  for (const key of Reflect.ownKeys(value)) {
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (!field || !('value' in field) || !immutable(field.value, ancestors)) return false;
  }
  ancestors.delete(value);
  return true;
}

const zeroMargins = () => Object.freeze({ top: 0, right: 0, bottom: 0, left: 0 });
const zeroAnchor = () => Object.freeze({ x: 0, y: 0 });

function dummyPort(id, side, order, y, edgeId, anchor, lineage) {
  return Object.freeze({ id: `${id}:${side}`, nodeId: id, side, order, declaredOrder: null,
    x: 0, y, width: 0, height: 0, anchor: anchor ?? zeroAnchor(), lineage: lineage ?? Object.freeze([edgeId]) });
}

// Only the internal layout pass discards the dummies before returning.
// Public calls (even observe:false) and observed phases retain independent
// leaves after structuredClone. Keep a single instrumented expansion.
const layoutPass = Symbol();
export function buildLayoutProperGraph(input, options) {
  return buildProperGraph(input, options, options?.observe === false ? layoutPass : undefined);
}

// Independently structured from LongEdgeSplitter/InvertedPortProcessor (pinned ELK source).
// Generated identities encode topology, never insertion counters or geometry.
export function buildProperGraph(input, { signal, invertedPorts = true } = {}, pass) {
  validateP2(input);
  const nodes = [...input.nodes], edges = [], chains = [];
  const logicalEdges = input.edges;
  const fixed = nodes.every(node => immutable(node)) && immutable(logicalEdges);
  const share = pass === layoutPass && fixed;
  let margins, anchor;
  // Only original endpoints need lookup. Adjacent dummies are already in
  // chain order and never need to be inserted into either input index.
  const nodeById = new IdMap(), portById = new IdMap();
  for (const node of nodes) nodeById.set(node.id, node);
  for (const node of nodes) for (const port of node.ports) portById.set(port.id, port);
  const makeDummy = (edge, quotedId, layer, role, lineage) => {
    const id = `dummy:[${quotedId},${layer},"${role}"]`;
    const height = role === 'span' ? edge.thickness : 0;
    const y = Math.floor(height / 2);
    const node = { id, kind: 'long_edge', dummyRole: role, displayName: '', layer,
      width: 0, height, margins: margins ?? zeroMargins(),
      portConstraints: 'FIXED_POS', lineage: lineage ?? Object.freeze([edge.id]),
      longEdgeSourcePortId: edge.sourcePortId, longEdgeTargetPortId: edge.targetPortId,
      ports: Object.freeze([dummyPort(id, 'WEST', 0, y, edge.id, anchor, lineage),
        dummyPort(id, 'EAST', 1, y, edge.id, anchor, lineage)]) };
    nodes.push(node);
    return node;
  };
  for (const edge of logicalEdges) {
    checkCancelled(signal);
    const source = nodeById.get(edge.sourceNodeId), target = nodeById.get(edge.targetNodeId);
    const invertSource = invertedPorts && portById.get(edge.sourcePortId).side === 'WEST';
    const invertTarget = invertedPorts && portById.get(edge.targetPortId).side === 'EAST';
    const first = invertSource ? source.layer : source.layer + 1;
    const count = target.layer - first + (invertTarget ? 1 : 0);
    const segmentIds = new Array(count + 1), dummyNodeIds = new Array(count);
    let lineage;
    if (share && count) {
      margins ??= zeroMargins();
      anchor ??= zeroAnchor();
      // The deep freeze check covers own fields. Only a plain [id] can
      // replace the generated record, never sparse arrays or extra fields.
      const ids = Object.hasOwn(edge, 'lineage') ? edge.lineage : undefined;
      if (Array.isArray(ids) && ids.length === 1 && Object.prototype.propertyIsEnumerable.call(ids, 0)
        && ids[0] === edge.id && Reflect.ownKeys(ids).length === 2) lineage = ids;
    }
    // P0 guarantees a string ID and P2 guarantees integral layers. The
    // remaining tuple items are integers and fixed, unescaped role names.
    const quotedId = JSON.stringify(edge.id);
    let previous = source, sourcePortId = edge.sourcePortId;
    for (let index = 0, layer = first; index <= count; index++, layer++) {
      let next = target, targetPortId = edge.targetPortId;
      if (index < count) {
        const role = layer === source.layer ? 'source_inverted' : layer === target.layer ? 'target_inverted' : 'span';
        next = makeDummy(edge, quotedId, layer, role, lineage);
        dummyNodeIds[index] = next.id;
        targetPortId = next.ports[0].id;
      }
      const sameLayer = previous.layer === next.layer;
      const id = `segment:[${quotedId},${index}]`;
      edges.push({ ...edge, id, sourcePortId, targetPortId, sourceNodeId: previous.id, targetNodeId: next.id,
        minimumLength: sameLayer ? 0 : 1, segmentIndex: index,
        segmentKind: sameLayer ? 'inverted_port' : 'inter_layer' });
      segmentIds[index] = id;
      if (index < count) {
        previous = next;
        sourcePortId = next.ports[1].id;
      }
    }
    chains.push({ logicalEdgeId: edge.id, segmentIds, dummyNodeIds });
  }
  nodes.sort((a, b) => compareIds(a.id, b.id));
  edges.sort((a, b) => compareIds(a.id, b.id));
  const layers = input.layers.map((layer) => ({ index: layer.index, nodeIds: [] }));
  for (const node of nodes) layers[node.layer].nodeIds.push(node.id);
  const result = { ...input, phase: 'proper', nodes, edges, layers,
    logicalEdges, chains, phaseData: { dummyCount: nodes.length - input.nodes.length,
      segmentCount: edges.length, invertedPorts } };
  validateProperGraph(result);
  freezeRecord(result);
  const { nodes: points, edges: segments, logicalEdges: originals, layers: ranks, chains: paths, ...metadata } = result;
  if (fixed && immutable(Object.freeze(metadata))) {
    snapshots.add(result);
    if (share) privateExpansions.add(result);
  }
  return result;
}
