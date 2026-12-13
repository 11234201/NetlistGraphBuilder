import { IdMap } from './id_map.js';
import { compareIds } from './protocol.js';

// ELK processes the largest component first. Break ties by canonical ID.
const compareComponents = (a, b) => b.length - a.length || compareIds(a[0], b[0]);

function rootOf(parent, index) {
  while (parent[index] !== index) {
    parent[index] = parent[parent[index]];
    index = parent[index];
  }
  return index;
}

export function connectedComponents(nodes, edges) {
  // Ordinals follow first occurrence, independently of union order.
  const ordinals = new IdMap();
  let ordered = true, previous;
  for (const { id } of nodes) {
    if (ordinals.has(id)) continue;
    if (ordered && ordinals.size && compareIds(previous, id) > 0) ordered = false;
    ordinals.set(id, ordinals.size);
    previous = id;
  }
  // P2 can receive a single isolated component. No union index is needed
  // for any edgeless input, even if an earlier phase removed self-loops.
  const components = [];
  if (edges.length === 0) {
    for (const id of ordinals.keys()) components.push([id]);
    return ordered ? components : components.sort(compareComponents);
  }
  const parent = new Uint32Array(ordinals.size);
  const sizes = new Uint32Array(ordinals.size).fill(1);
  for (let i = 0; i < parent.length; i++) parent[i] = i;
  let count = ordinals.size;
  for (const edge of edges) {
    const source = ordinals.get(edge.sourceNodeId), target = ordinals.get(edge.targetNodeId);
    if (source === undefined || target === undefined) throw new TypeError('Unknown component endpoint');
    let a = rootOf(parent, source), b = rootOf(parent, target);
    if (a === b) continue;
    if (sizes[a] < sizes[b]) { const swap = a; a = b; b = swap; }
    parent[b] = a;
    sizes[a] += sizes[b];
    count--;
  }
  if (count === 1) {
    const ids = [...ordinals.keys()];
    return [ordered ? ids : ids.sort(compareIds)];
  }
  // Allocate exact-size output arrays, then reuse the root sizes as cursors.
  const buckets = new Array(ordinals.size);
  let index = 0;
  for (const id of ordinals.keys()) {
    const root = rootOf(parent, index++);
    if (!buckets[root]) {
      buckets[root] = new Array(sizes[root]);
      components.push(buckets[root]);
      sizes[root] = 0;
    }
    buckets[root][sizes[root]++] = id;
  }
  if (!ordered) for (const ids of components) ids.sort(compareIds);
  return components.sort(compareComponents);
}
