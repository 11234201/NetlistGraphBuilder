import { compareIds } from './protocol.js';

const boundaryGroupCache=new WeakMap();
const zeroInLayerCache=new WeakMap();
const frozenData=(record,keys)=>Object.isFrozen(record)&&keys.every(key=>
  Object.hasOwn(Object.getOwnPropertyDescriptor(record,key)??{},'value'));
const staticEdge=(edge)=>Object.isFrozen(edge)&&['id','sourcePortId','targetPortId']
  .every((key)=>Object.hasOwn(Object.getOwnPropertyDescriptor(edge,key)??{},'value'));

class Fenwick {
  constructor(size, storage) {
    this.tree = storage ? storage.tree.subarray(0, size + 2) : new Float64Array(size + 2);
    this.counts = storage ? storage.counts.subarray(0, size + 1) : new Float64Array(size + 1);
    this.size = 0;
  }
  reset() { this.tree.fill(0); this.counts.fill(0); this.size = 0; }
  add(position, count) {
    this.counts[position] += count; this.size += count;
    for (let i = position + 1; i < this.tree.length; i += i & -i) this.tree[i] += count;
  }
  below(position) { let sum = 0; for (let i = position; i > 0; i -= i & -i) sum += this.tree[i]; return sum; }
  clearAt(position) { this.add(position, -this.counts[position]); }
}

export function crossingContext(graph, { cacheMutableQueries = true } = {}) {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const incoming = new Map(), outgoing = new Map(), incident = new Map();
  for (const node of graph.nodes) for (const port of node.ports) {
    incoming.set(port.id, []); outgoing.set(port.id, []); incident.set(port.id, []);
  }
  const boundaries = Array.from({ length: Math.max(0, graph.layers.length - 1) }, () => []);
  for (const edge of graph.edges) {
    incoming.get(edge.targetPortId).push(edge); outgoing.get(edge.sourcePortId).push(edge);
    incident.get(edge.sourcePortId).push(edge); incident.get(edge.targetPortId).push(edge);
    if (edge.segmentKind === 'inter_layer') boundaries[nodes.get(edge.sourceNodeId).layer].push(edge);
  }
  const context={ nodes, incoming, outgoing, incident, boundaries };
  if (!cacheMutableQueries) return context;
  const cache=new Map();
  for(const edges of boundaries)if(edges.every(staticEdge)){
    cache.set(edges,{members:[...edges],groups:buildBoundaryGroups(edges)});
  }
  boundaryGroupCache.set(context,cache);
  // A complete inter-layer-only incidence has exactly zero in-layer score.
  // Scratch arrays remain mutable; every reference/member is guarded at use.
  if(graph.nodes.every(node=>frozenData(node,['id','ports'])&&Object.isFrozen(node.ports)
    &&node.ports.every(port=>frozenData(port,['id','side'])))
    &&[...incident.values()].every(edges=>edges.every(edge=>frozenData(edge,['segmentKind'])&&edge.segmentKind==='inter_layer'))){
    zeroInLayerCache.set(context,{nodes:[...nodes],incident:[...incident].map(([id,edges])=>({id,edges,members:[...edges]}))});
  }
  return context;
}

function hasZeroInLayerScore(context,layers){
  const cached=zeroInLayerCache.get(context);
  return !!cached&&context.nodes.size===cached.nodes.length&&context.incident.size===cached.incident.length
    &&cached.nodes.every(([id,node])=>context.nodes.get(id)===node)
    &&cached.incident.every(({id,edges,members})=>context.incident.get(id)===edges&&edges.length===members.length
      &&members.every((edge,index)=>edges[index]===edge))
    &&layers.every(ids=>ids.every(id=>context.nodes.has(id)));
}

// Shared-port connected hyperedges, not logical-edge multiplicity. Independent DSU formulation.
function buildBoundaryGroups(edges) {
  const sources = new Set(edges.map((edge) => edge.sourcePortId)), targets = new Set(edges.map((edge) => edge.targetPortId));
  const parent = new Map();
  const root = (id) => {
    if (!parent.has(id)) parent.set(id, id);
    let current = id;
    while (parent.get(current) !== current) current = parent.get(current);
    while (parent.get(id) !== id) { const next = parent.get(id); parent.set(id, current); id = next; }
    return current;
  };
  for (const edge of edges) {
    const source = root(edge.sourcePortId), target = root(edge.targetPortId);
    if (source !== target) parent.set(target, source);
  }
  const groups = new Map();
  for (const edge of edges) {
    const id = root(edge.sourcePortId);
    const group = groups.get(id) ?? { key: edge.id, left: new Set(), right: new Set() };
    group.left.add(edge.sourcePortId); group.right.add(edge.targetPortId);
    groups.set(id, group);
  }
  return {sources,targets,groups:[...groups.values()]};
}

function hyperedgeScore(left, right, edges, context) {
  if (!edges.length) return 0;
  const cached=boundaryGroupCache.get(context)?.get(edges);
  const topology=cached&&cached.members.length===edges.length&&cached.members.every((edge,index)=>edge===edges[index])
    ?cached.groups:buildBoundaryGroups(edges);
  const sourceRanks = new Map(), targetRanks = new Map();
  for (const id of left) for (const port of context.nodes.get(id).ports) {
    if (topology.sources.has(port.id)) sourceRanks.set(port.id, sourceRanks.size);
  }
  for (const id of right) {
    const ports = context.nodes.get(id).ports;
    for (let index = ports.length - 1; index >= 0; index--) {
      const portId = ports[index].id;
      if (topology.targets.has(portId)) targetRanks.set(portId, targetRanks.size);
    }
  }
  const boxes = topology.groups.map((group) => {
    let upperLeft = Infinity, lowerLeft = -Infinity, upperRight = Infinity, lowerRight = -Infinity;
    for (const id of group.left) {
      const rank = sourceRanks.get(id);
      upperLeft = Math.min(upperLeft, rank); lowerLeft = Math.max(lowerLeft, rank);
    }
    for (const id of group.right) {
      const rank = targetRanks.get(id);
      upperRight = Math.min(upperRight, rank); lowerRight = Math.max(lowerRight, rank);
    }
    return { key: group.key, upperLeft, lowerLeft, upperRight, lowerRight };
  });
  return scoreBoxes(boxes, targetRanks.size);
}

function scoreBoxes(boxes, targetCount) {
  boxes.sort((a, b) => a.upperLeft - b.upperLeft || a.upperRight - b.upperRight || compareIds(a.key, b.key));
  const tree = new Fenwick(targetCount);
  let score = 0;
  for (const box of boxes) { score += tree.size - tree.below(box.upperRight + 1); tree.add(box.upperRight, 1); }
  for (const side of ['Left', 'Right']) {
    if (boxes.every((box) => box[`upper${side}`] === box[`lower${side}`])) continue;
    const corners = boxes.flatMap((box) => [
      { key: box.key, pos: box[`upper${side}`], other: box[`lower${side}`], lower: false },
      { key: box.key, pos: box[`lower${side}`], other: box[`upper${side}`], lower: true }]);
    corners.sort((a, b) => a.pos - b.pos || a.other - b.other || compareIds(a.key, b.key) || Number(a.lower) - Number(b.lower));
    let open = 0;
    for (const corner of corners) { if (corner.lower) score += --open; else open++; }
  }
  return score;
}

// A connected set of boundary ports contributes one upper corner per side.
// Union the segment indices at each port once. A source port and a target
// port on the same node are independent (they belong to different cuts).
function indexedGroups(graph, index) {
  const { owner, source, target } = index;
  const left = new Uint32Array(owner.length), right = new Uint32Array(owner.length);
  const parent = new Uint32Array(graph.edges.length + 1);
  function root(i) {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  }
  const local = new Map(), activeLayers = new Set();
  function link(port, other) {
    if (!local.has(port)) local.set(port, []);
    local.get(port).push(other);
  }
  for (let i = 0; i < graph.edges.length; i++) {
    const a = source[i], b = target[i];
    if (graph.edges[i].segmentKind !== 'inter_layer') {
      link(a, b);
      link(b, a);
      activeLayers.add(index.nodes[owner[a]].layer);
      continue;
    }
    const token = i + 1;
    parent[token] = token;
    const x = left[a] ? root(left[a]) : token;
    const y = right[b] ? root(right[b]) : token;
    parent[y] = x;
    left[a] = right[b] = x;
  }
  const sizes = groups => {
    const counts = new Uint32Array(parent.length);
    for (let i = 0; i < groups.length; i++) if (groups[i]) {
      groups[i] = root(groups[i]);
      counts[groups[i]]++;
    }
    return counts;
  };
  return { left, right, leftSizes: sizes(left), rightSizes: sizes(right), local, activeLayers };
}

export function indexedSweepCounter(graph, index) {
  const { start, nodes, owner, incoming, outgoing } = index;
  const { left, right, leftSizes, rightSizes, local, activeLayers } = indexedGroups(graph, index);
  const seen = new Uint32Array(leftSizes.length), ranks = new Uint32Array(leftSizes.length);
  const positions = activeLayers.size ? new Uint32Array(owner.length) : null;
  // Boundaries and in-layer sides run serially and reset before each use.
  // Limit both updates and clearing to the original layer's prefix. The
  // next wider view clears its own tail before it can read a stale value.
  let largest = 0;
  const capacities = graph.layers.map(layer => {
    let count = 0;
    for (const id of layer.nodeIds) count += nodes[index.byId.get(id)].ports.length;
    if (count > largest) largest = count;
    return count;
  });
  const storage = capacities.length ? new Fenwick(largest) : null;
  // The mapped result can inherit a caller's Array species. Do not invoke
  // that species constructor a second time for private workspace views.
  const trees = new Array(capacities.length);
  for (let i = 0; i < trees.length; i++) {
    if (i in capacities) trees[i] = new Fenwick(capacities[i], storage);
  }
  function scan(ids, groups, sizes, reverse, tree) {
    let open = 0, score = 0, rank = 0;
    for (const id of ids) {
      const first = start[id], end = start[id + 1];
      for (let j = first; j < end; j++) {
        const group = groups[reverse ? end - 1 - (j - first) : j];
        if (!group) continue;
        const visits = ++seen[group];
        if (visits === 1) {
          open++;
          if (reverse) ranks[group] = rank++;
          else {
            const position = ranks[group];
            score += tree.size - tree.below(position + 1);
            tree.add(position, 1);
          }
        }
        // Each active port occurs exactly once. Reset the group when it
        // closes, before the next side, boundary or invocation can use it.
        if (visits === sizes[group]) {
          score += --open;
          seen[group] = 0;
        }
      }
    }
    return score;
  }

  const ordered = [], ends = [];
  function inLayer(ids, side, tree) {
    ordered.length = 0;
    tree.reset();
    for (const id of ids) {
      const ports = nodes[id].ports;
      for (let i = 0; i < ports.length; i++) {
        const j = side === 'WEST' ? ports.length - 1 - i : i;
        if (ports[j].side !== side) continue;
        const p = start[id] + j;
        positions[p] = ordered.length;
        ordered.push(p);
      }
    }
    let score = 0;
    for (let i = 0; i < ordered.length; i++) {
      const p = ordered[i];
      tree.clearAt(i);
      const neighbors = local.get(p);
      ends.length = 0;
      if (neighbors) for (const other of neighbors) {
        const node = owner[other], end = positions[other];
        if (nodes[node].ports[other - start[node]].side === side && end > i) {
          score += tree.below(end);
          ends.push(end);
        }
      }
      const incident = incoming.offset[p + 1] - incoming.offset[p] + outgoing.offset[p + 1] - outgoing.offset[p];
      score += tree.size * (incident - (neighbors?.length ?? 0));
      for (const end of ends) tree.add(end, 1);
    }
    return score;
  }
  return layers => {
    let score = 0;
    for (let i = 1; i < layers.length; i++) {
      const tree = trees[i];
      tree.reset();
      score += scan(layers[i], right, rightSizes, true, tree) + scan(layers[i - 1], left, leftSizes, false, tree);
    }
    for (const i of activeLayers) {
      score += inLayer(layers[i], 'WEST', trees[i]);
      score += inLayer(layers[i], 'EAST', trees[i]);
    }
    return score;
  };
}

// Standalone callers can supply a mutable string-keyed context, including
// edited boundaries. Only orderLayers owns a fixed ordinal topology.
export function createSweepCrossingCounter(graph, context = crossingContext(graph)) {
  return layers => countCrossings(graph, layers, context);
}

function inLayerScore(layer, side, context) {
  const ports = layer.flatMap((id) => {
    const matching = context.nodes.get(id).ports.filter((port) => port.side === side);
    return side === 'WEST' ? matching.reverse() : matching;
  });
  const ranks = new Map(ports.map((port, index) => [port.id, index]));
  const tree = new Fenwick(ports.length);
  let score = 0;
  for (const port of ports) {
    const position = ranks.get(port.id); tree.clearAt(position);
    const ends = []; let betweenCount = 0;
    for (const edge of context.incident.get(port.id)) {
      if (edge.segmentKind === 'inter_layer') betweenCount++;
      else {
        const other = edge.sourcePortId === port.id ? edge.targetPortId : edge.sourcePortId;
        const end = ranks.get(other);
        if (end > position) { score += tree.below(end); ends.push(end); }
      }
    }
    score += tree.size * betweenCount;
    for (const end of ends) tree.add(end, 1);
  }
  return score;
}

export function countCrossings(graph, layers = graph.layers.map((layer) => layer.nodeIds), context = crossingContext(graph)) {
  let score = 0;
  for (let i = 0; i < layers.length - 1; i++) score += hyperedgeScore(layers[i], layers[i + 1], context.boundaries[i], context);
  if(!hasZeroInLayerScore(context,layers))for (const layer of layers) for (const side of ['WEST', 'EAST']) score += inLayerScore(layer, side, context);
  return score;
}
