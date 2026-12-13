import { compareIds, freezeRecord, checkCancelled } from './protocol.js';
import { validateP0 } from './validate_p0.js';
import { validateP1 } from './validate_p1.js';

class FirstMemberHeap {
  constructor(ids,ordinals){this.ids=ids;this.heap=[];this.ordinals=ordinals;}
  add(id){
    const value=this.ordinals.get(id),heap=this.heap;let index=heap.length;heap.push(value);
    while(index>0){const parent=Math.floor((index-1)/2);if(heap[parent]<=value)break;heap[index]=heap[parent];index=parent;}
    heap[index]=value;
  }
  first(members){
    const heap=this.heap;
    while(heap.length){
      const first=heap[0],last=heap.pop();
      if(heap.length){let index=0;
        while(index*2+1<heap.length){let child=index*2+1;if(child+1<heap.length&&heap[child+1]<heap[child])child++;
          if(heap[child]>=last)break;heap[index]=heap[child];index=child;}
        heap[index]=last;
      }
      const id=this.ids[first];if(members.has(id))return id;
    }
  }
}

// Built once, only when source/sink peeling leaves a choice. Every pending
// node owns one slot. Both heap positions and ordinals index real JS arrays,
// while the cached difference keeps the full precision of the two degrees.
class OutflowHeap {
  constructor(ids, ordinals, pending, degrees) {
    this.ids = ids;
    this.size = pending.size;
    this.heap = new Uint32Array(this.size);
    this.position = new Uint32Array(ids.length);
    this.flow = new Float64Array(ids.length);
    this.ordered = true;
    let index = 0, previous;
    for (const id of pending) {
      const ordinal = ordinals.get(id), degree = degrees.get(id);
      if (index && compareIds(previous, id) > 0) this.ordered = false;
      previous = id;
      this.flow[ordinal] = degree.outgoing - degree.incoming;
      this.write(index++, ordinal);
    }
    for (let i = Math.floor(this.size / 2) - 1; i >= 0; i--) this.down(i, this.heap[i]);
  }

  first() { return this.ids[this.heap[0]]; }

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

  update(ordinal, degree) {
    // Recompute after each incident edge. Incrementing the cached difference
    // instead would round differently for large direction priorities.
    this.flow[ordinal] = degree.outgoing - degree.incoming;
    this.repair(this.position[ordinal], ordinal);
  }
}

// Behavioral source: ELK p1cycles/GreedyCycleBreaker at pinned 28e5173.
// Adaptation: canonical ID ties replace incidental FIFO/RNG ties. Weighted degree
// counts parallel logical edges, including branches sharing a physical source port.
export function orientGraph(input, { signal } = {}) {
  validateP0(input);
  checkCancelled(signal);
  const ids = input.nodes.map((node) => node.id);
  const incident = new Map(ids.map((id) => [id, []]));
  const degrees = new Map(ids.map((id) => [id, { incoming: 0, outgoing: 0 }]));
  for (const edge of input.edges) {
    const weight = Math.max(0, edge.directionPriority) + 1;
    degrees.get(edge.sourceNodeId).outgoing += weight;
    degrees.get(edge.targetNodeId).incoming += weight;
    incident.get(edge.sourceNodeId).push({ edge, weight });
    incident.get(edge.targetNodeId).push({ edge, weight });
  }
  const pending = new Set(ids), sources = new Set(), sinks = new Set();
  const ordinals = new Map();
  for (let i = 0; i < ids.length; i++) ordinals.set(ids[i], i);
  const sourceHeap = new FirstMemberHeap(ids, ordinals), sinkHeap = new FirstMemberHeap(ids, ordinals);
  let outflow;
  const left = [], right = [], decisions = [];
  const classify = (id) => {
    if (!pending.has(id)) return;
    const degree = degrees.get(id);
    if (degree.outgoing === 0) { if(!sinks.has(id))sinkHeap.add(id);sinks.add(id); sources.delete(id); }
    else if (degree.incoming === 0) {if(!sources.has(id))sourceHeap.add(id);sources.add(id);}
  };
  ids.forEach(classify);
  const remove = (id, role) => {
    const degree = degrees.get(id);
    decisions.push({ nodeId: id, role, outflow: degree.outgoing - degree.incoming });
    (role === 'sink' ? right : left).push(id);
    pending.delete(id);
    outflow?.remove(ordinals.get(id));
    sources.delete(id); sinks.delete(id);
    for (const { edge, weight } of incident.get(id)) {
      const other = edge.sourceNodeId === id ? edge.targetNodeId : edge.sourceNodeId;
      if (!pending.has(other)) continue;
      const neighbor = degrees.get(other);
      neighbor[edge.sourceNodeId === id ? 'incoming' : 'outgoing'] -= weight;
      outflow?.update(ordinals.get(other), neighbor);
      classify(other);
    }
  };
  while (pending.size) {
    checkCancelled(signal);
    while (sinks.size) remove(sinkHeap.first(sinks), 'sink');
    while (sources.size) remove(sourceHeap.first(sources), 'source');
    if (pending.size) {
      outflow ??= new OutflowHeap(ids, ordinals, pending, degrees);
      const chosen = outflow.first();
      remove(chosen, 'maximum-outflow');
    }
  }
  const order = [...left, ...right.reverse()];
  const position = new Map(order.map((id, index) => [id, index]));
  const feedbackEdges = [];
  const edges = input.edges.map((edge) => {
    const reversed = position.get(edge.sourceNodeId) > position.get(edge.targetNodeId);
    if (!reversed) return edge;
    feedbackEdges.push(edge.id);
    return { ...edge, sourceNodeId: edge.targetNodeId, targetNodeId: edge.sourceNodeId,
      sourcePortId: edge.targetPortId, targetPortId: edge.sourcePortId, reversed: !edge.reversed };
  });
  const output = { ...input, phase: 'p1', edges,
    phaseData: { order, decisions, feedbackEdges } };
  validateP1(output);
  return freezeRecord(output);
}
