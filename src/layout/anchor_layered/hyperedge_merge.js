import { isProperSnapshot } from './proper_graph.js';
import { isAnchorOrderSnapshot } from './anchor_profile.js';
import { IdMap } from './id_map.js';
import { addPortSlot } from './port_index.js';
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

function portConnectivity(input, nodeAt, { portCount, portSlot }) {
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
    if (!inverted(nodeAt(id))) return;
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

// All replacements here preserve length. Allocate once on the first change,
// even if that change occurs near the end of a large segment array.
function mapChanged(records, update) {
  let copy;
  for (let i = 0; i < records.length; i++) {
    const item = records[i], next = update(item);
    if (next !== item) {
      copy ??= records.slice();
      copy[i] = next;
    }
  }
  return copy ?? records;
}

// Standalone replay accepts plain records with live or non-enumerable
// fields. Snapshot each own value once, including sparse lineage arrays.
// Only freeze private objects, even when the caller supplied a frozen root.
function snapshotInput(value, copies = new WeakMap(), root = true) {
  if (value === null || typeof value !== 'object') return value;
  if (copies.has(value)) return copies.get(value);
  const array = Array.isArray(value);
  const copy = array ? new Array(value.length) : {};
  copies.set(value, copy);
  for (const key of Reflect.ownKeys(value)) {
    if (array && key === 'length') continue;
    const field = Object.getOwnPropertyDescriptor(value, key);
    if (!field) continue;
    // Keep the property position and top-level read of the original spread.
    // Superseded evidence can include entire sweeps. Never walk its children.
    const replaced = root && (key === 'phaseData' || key === 'mergeEquivalences');
    const child = value[key];
    Object.defineProperty(copy, key, { enumerable: field.enumerable,
      value: replaced ? undefined : snapshotInput(child, copies, false) });
  }
  return Object.freeze(copy);
}

export function mergeHyperedgeDummies(input, { signal } = {}) {
  const internal = isProperSnapshot(input) || isAnchorOrderSnapshot(input);
  if (!internal) {
    // Preserve the original diagnostic order even if a later getter throws.
    // Revalidate the actual values read by the clone before using its slots.
    validateProperGraph(input);
    if (input.nodes.length) checkCancelled(signal);
    input = snapshotInput(input);
  }
  const index = validateMergeInput(input);
  if (input.nodes.length) checkCancelled(signal);
  const nodeAt = id => input.nodes[index.nodeSlot(id)];
  const nets = new Array(input.nodes.length);
  for (let i = 0; i < input.nodes.length; i++) {
    const node = input.nodes[i];
    if (node.kind === 'long_edge') nets[i] = commonNet(node, input, index);
  }
  let connectivity;
  const representatives = new IdMap(), equivalences = [];
  // There are two replacement ports per consumed dummy.
  let portReplacements = new Map();
  function keepsOwner(current, previous) {
    const { opposite } = connectivity;
    if (inverted(previous) || !opposite.has(current.id)) return true;
    return opposite.get(current.id).every(id =>
      id !== current.id && inverted(nodeAt(representatives.get(id) ?? id)));
  }

  let nodes = input.nodes;
  function setNode(slot, node) {
    if (nodes === input.nodes) nodes = input.nodes.slice();
    nodes[slot] = node;
  }
  const layers = mapChanged(input.layers, layer => {
    let ids, previous, previousSlot, parts, source, target;
    let order = 0;
    // Finish a representative only once, after its last absorption.
    function finish() {
      if (!previous) return;
      if (parts || (!internal && previous.kind === 'long_edge')) {
        const lineage = mergeDummyLineage(parts ?? [previous.lineage]);
        const ports = previous.ports.map(port => ({ ...port, lineage }));
        const copy = { ...previous, order, lineage, ports };
        if (parts) {
          copy.longEdgeSourcePortId = source;
          copy.longEdgeTargetPortId = target;
        }
        setNode(previousSlot, copy);
      } else if (previous.order !== order) {
        setNode(previousSlot, { ...previous, order });
      }
      order++;
    }
    for (const id of layer.nodeIds) {
      checkCancelled(signal);
      const slot = index.nodeSlot(id), current = input.nodes[slot];
      const sameNet = previous?.kind === 'long_edge' && current.kind === 'long_edge'
        && nets[previousSlot] !== null && nets[previousSlot] === nets[slot];
      if (sameNet && !connectivity) connectivity = portConnectivity(input, nodeAt, index);
      if (sameNet && connectivity.root(previous.ports[0].id) === connectivity.root(current.ports[0].id)
          && keepsOwner(current, previous)) {
        representatives.set(id, previous.id);
        portReplacements = addPortSlot(portReplacements, current.ports[0].id, previous.ports[0]);
        portReplacements = addPortSlot(portReplacements, current.ports[1].id, previous.ports[1]);
        if (!parts) {
          parts = [previous.lineage];
          source = previous.longEdgeSourcePortId;
          target = previous.longEdgeTargetPortId;
        }
        parts.push(current.lineage);
        if (source !== current.longEdgeSourcePortId) source = null;
        if (target !== current.longEdgeTargetPortId) target = null;
        equivalences.push({ consumedNodeId: id, producedNodeId: previous.id, logicalEdgeIds: current.lineage,
          consumedPortIds: current.ports.map(port => port.id), producedPortIds: previous.ports.map(port => port.id) });
        setNode(slot, null);
        ids ??= layer.nodeIds.slice(0, order + 1);
      } else {
        finish();
        previous = current;
        previousSlot = slot;
        parts = null;
        if (ids) ids.push(id);
      }
    }
    finish();
    if (internal && !ids) return layer;
    return { index: layer.index, nodeIds: ids ?? layer.nodeIds };
  });

  if (equivalences.length) {
    let count = 0;
    for (const node of nodes) if (node) nodes[count++] = node;
    nodes.length = count;
  }
  const edges = !portReplacements.size ? input.edges : mapChanged(input.edges, edge => {
    const from = portReplacements.get(edge.sourcePortId), to = portReplacements.get(edge.targetPortId);
    if (!from && !to) return edge;
    return { ...edge, sourcePortId: from?.id ?? edge.sourcePortId, targetPortId: to?.id ?? edge.targetPortId,
      sourceNodeId: from?.nodeId ?? edge.sourceNodeId, targetNodeId: to?.nodeId ?? edge.targetNodeId };
  });
  const chains = !representatives.size ? input.chains : mapChanged(input.chains, chain => {
    const dummyNodeIds = mapChanged(chain.dummyNodeIds, id => representatives.get(id) ?? id);
    if (dummyNodeIds === chain.dummyNodeIds) return chain;
    return { ...chain, dummyNodeIds };
  });
  const result = { ...input, phase: 'hyperedge_merge', nodes, layers, edges, chains,
    mergeEquivalences: equivalences, phaseData: { mergedDummyCount: equivalences.length } };
  validateProperGraph(result, input.edges);
  return freezeRecord(result);
}
