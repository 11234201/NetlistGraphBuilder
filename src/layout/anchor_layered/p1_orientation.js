import { IdMap } from './id_map.js';
import { compareIds, freezeRecord, checkCancelled, PhaseError } from './protocol.js';
import { validateP0 } from './validate_p0.js';
import { validateP1 } from './validate_p1.js';

// Zero state means removed. Membership bits are separate from the ordinal,
// so vertex zero is always a valid heap entry.
const PENDING = 1, SOURCE = 2, SINK = 4;

class FirstMemberHeap {
  constructor(){this.heap=[];}
  add(value){
    const heap=this.heap;let index=heap.length;heap.push(value);
    while(index>0){const parent=Math.floor((index-1)/2);if(heap[parent]<=value)break;heap[index]=heap[parent];index=parent;}
    heap[index]=value;
  }
  first(state, membership){
    const heap=this.heap;
    while(heap.length){
      const first=heap[0],last=heap.pop();
      if(heap.length){let index=0;
        while(index*2+1<heap.length){let child=index*2+1;if(child+1<heap.length&&heap[child+1]<heap[child])child++;
          if(heap[child]>=last)break;heap[index]=heap[child];index=child;}
        heap[index]=last;
      }
      if(state[first] & membership)return first;
    }
  }
}

// Built once, only when source/sink peeling leaves a choice. Every pending
// node owns one slot. Both heap positions and ordinals index real JS arrays,
// while the cached difference keeps the full precision of the two degrees.
class OutflowHeap {
  constructor(ids, state, remaining, incoming, outgoing) {
    this.ids = ids;
    this.size = remaining;
    this.heap = new Uint32Array(this.size);
    this.position = new Uint32Array(ids.length);
    this.flow = new Float64Array(ids.length);
    this.ordered = true;
    let index = 0, previous;
    for (let ordinal = 0; ordinal < ids.length; ordinal++) {
      if (!state[ordinal]) continue;
      const id = ids[ordinal];
      if (index && compareIds(previous, id) > 0) this.ordered = false;
      previous = id;
      this.flow[ordinal] = outgoing[ordinal] - incoming[ordinal];
      this.write(index++, ordinal);
    }
    for (let i = Math.floor(this.size / 2) - 1; i >= 0; i--) this.down(i, this.heap[i]);
  }

  first() { return this.heap[0]; }

  higher(a, b) {
    const left = this.flow[a], right = this.flow[b];
    if (left !== right) return left > right;
    // P0 normally sorts IDs. Stand-alone phase callers may supply a different
    // node order, which still owns source/sink ties but not maximum-flow ties.
    return this.ordered ? a < b : (compareIds(this.ids[a], this.ids[b]) || a - b) < 0;
  }

  write(index, ordinal) {
    this.heap[index] = ordinal;
    this.position[ordinal] = index;
  }

  down(index, ordinal) {
    while (index * 2 + 1 < this.size) {
      let child = index * 2 + 1;
      if (child + 1 < this.size && this.higher(this.heap[child + 1], this.heap[child])) child++;
      if (!this.higher(this.heap[child], ordinal)) break;
      this.write(index, this.heap[child]);
      index = child;
    }
    this.write(index, ordinal);
  }

  repair(index, ordinal) {
    const start = index;
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (!this.higher(ordinal, this.heap[parent])) break;
      this.write(index, this.heap[parent]);
      index = parent;
    }
    if (index === start) this.down(index, ordinal);
    else this.write(index, ordinal);
  }

  remove(ordinal) {
    const index = this.position[ordinal];
    this.size--;
    if (index < this.size) this.repair(index, this.heap[this.size]);
  }

  update(ordinal, flow) {
    // Recompute after each incident edge. Incrementing the cached difference
    // instead would round differently for large direction priorities.
    this.flow[ordinal] = flow;
    this.repair(this.position[ordinal], ordinal);
  }
}

// Node and edge ordinals index JS arrays. Offsets can be twice as large as
// the edge count; use exact Number offsets when they exceed uint32. Native
// constructors still enforce the host's byte and typed-array capacities.
function buildIncidence(ids, edges) {
  const n = ids.length, m = edges.length;
  const maxUint32 = 0xffffffff;
  if (!Number.isSafeInteger(n) || n < 0 || n > maxUint32 ||
      !Number.isSafeInteger(m) || m < 0 || m > maxUint32) {
    throw new RangeError('P1 incidence count outside JS array capacity');
  }
  const slots = 2 * m;
  const Offset = slots > maxUint32 ? Float64Array : Uint32Array;
  const offsets = new Offset(n + 1), incident = new Uint32Array(slots);
  const source = new Uint32Array(m), target = new Uint32Array(m);
  const weights = new Float64Array(m);
  const incoming = new Float64Array(n), outgoing = new Float64Array(n);
  const ordinals = new IdMap();
  for (let i = 0; i < n; i++) ordinals.set(ids[i], i);
  for (let i = 0; i < m; i++) {
    const edge = edges[i], weight = Math.max(0, edge.directionPriority) + 1;
    const a = ordinals.get(edge.sourceNodeId), b = ordinals.get(edge.targetNodeId);
    // Never let an invalid endpoint silently coerce to ordinal zero.
    if (a === undefined || b === undefined) throw new PhaseError('p0', 'port-owner-mismatch', [edge.id]);
    source[i] = a; target[i] = b; weights[i] = weight;
    outgoing[a] += weight; incoming[b] += weight;
    offsets[a]++; offsets[b]++;
  }
  for (let i = 1; i < n; i++) offsets[i] += offsets[i - 1];
  offsets[n] = slots;
  // Fill each row backwards from its exclusive end. The final cursors are
  // the row starts, with parallel edges still in the original input order.
  for (let i = m - 1; i >= 0; i--) {
    incident[--offsets[target[i]]] = i;
    incident[--offsets[source[i]]] = i;
  }
  return { offsets, incident, source, target, weights, incoming, outgoing };
}

// P2 can share the immutable children of a P1 snapshot. A shallowly
// frozen copy supplied by a standalone caller does not have this identity.
const orientations = new WeakSet();

export function isOrientationSnapshot(graph) {
  return orientations.has(graph);
}

// Behavioral source: ELK p1cycles/GreedyCycleBreaker at pinned 28e5173.
// Adaptation: canonical ID ties replace incidental FIFO/RNG ties. Weighted degree
// counts parallel logical edges, including branches sharing a physical source port.
export function orientGraph(input, { signal } = {}) {
  validateP0(input);
  checkCancelled(signal);
  const output = orientPending(input, signal);
  validateP1(output);
  freezeRecord(output);
  orientations.add(output);
  return output;
}

// Keep the incidence arrays local to the search. Independent P1 validation
// reconstructs the working DAG after the search's scratch becomes unreachable.
function orientPending(input, signal) {
  const ids = input.nodes.map((node) => node.id);
  const table = buildIncidence(ids, input.edges);
  const { offsets, incident, source, target, weights, incoming, outgoing } = table;
  const state = new Uint8Array(ids.length).fill(PENDING);
  const sourceHeap = new FirstMemberHeap(), sinkHeap = new FirstMemberHeap();
  let outflow;
  const order = new Array(ids.length), position = new Uint32Array(ids.length), decisions = [];
  let left = 0, right = ids.length, remaining = ids.length;
  const classify = (node) => {
    if (outgoing[node] === 0) {
      if (!(state[node] & SINK)) sinkHeap.add(node);
      state[node] = SINK;
    } else if (incoming[node] === 0) {
      if (!(state[node] & SOURCE)) sourceHeap.add(node);
      state[node] |= SOURCE;
    }
  };
  for (let i = 0; i < ids.length; i++) classify(i);
  const remove = (node, role) => {
    decisions.push({ nodeId: ids[node], role, outflow: outgoing[node] - incoming[node] });
    const rank = role === 'sink' ? --right : left++;
    order[rank] = ids[node]; position[node] = rank;
    state[node] = 0;
    remaining--;
    outflow?.remove(node);
    for (let k = offsets[node]; k < offsets[node + 1]; k++) {
      const edge = incident[k], from = source[edge] === node;
      const other = from ? target[edge] : source[edge];
      if (!state[other]) continue;
      if (from) incoming[other] -= weights[edge];
      else outgoing[other] -= weights[edge];
      outflow?.update(other, outgoing[other] - incoming[other]);
      classify(other);
    }
  };
  while (remaining) {
    checkCancelled(signal);
    let node;
    while ((node = sinkHeap.first(state, SINK)) !== undefined) remove(node, 'sink');
    while ((node = sourceHeap.first(state, SOURCE)) !== undefined) remove(node, 'source');
    if (remaining) {
      outflow ??= new OutflowHeap(ids, state, remaining, incoming, outgoing);
      const chosen = outflow.first();
      remove(chosen, 'maximum-outflow');
    }
  }
  const feedbackEdges = [];
  const edges = input.edges.map((edge, index) => {
    const reversed = position[source[index]] > position[target[index]];
    if (!reversed) return edge;
    feedbackEdges.push(edge.id);
    return { ...edge, sourceNodeId: edge.targetNodeId, targetNodeId: edge.sourceNodeId,
      sourcePortId: edge.targetPortId, targetPortId: edge.sourcePortId, reversed: !edge.reversed };
  });
  return { ...input, phase: 'p1', edges,
    phaseData: { order, decisions, feedbackEdges } };
}
