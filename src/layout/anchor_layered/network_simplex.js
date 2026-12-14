import { PhaseError, compareIds, checkCancelled } from './protocol.js';

export const SUBTREE_PEEL_NODE_THRESHOLD = 40;
const NEGATIVE_CUT_TOLERANCE = -1e-10;
const slack = (edge, ranks) => ranks.get(edge.targetNodeId) - ranks.get(edge.sourceNodeId) - edge.minimumLength;
const otherEnd = (edge, id) => edge.sourceNodeId === id ? edge.targetNodeId : edge.sourceNodeId;

// Private ordinal identities allow indexed lookup without changing Map's
// insertion order. Plain values preserve the arithmetic's existing semantics.
class IndexedRanks {
  constructor(ids, capacity) {
    this.values_ = new Array(capacity).fill(0);
    this.present_ = new Uint8Array(capacity);
    this.order_ = [...ids];
    for (const id of ids) this.present_[id] = 1;
  }
  get(id) { return this.present_[id] ? this.values_[id] : undefined; }
  set(id, value) {
    if (!this.present_[id]) { this.present_[id] = 1; this.order_.push(id); }
    this.values_[id] = value;
    return this;
  }
  *values() { for (const id of this.order_) yield this.values_[id]; }
  *[Symbol.iterator]() { for (const id of this.order_) yield [id, this.values_[id]]; }
}

function adjacency(ids, edges) {
  const result = [];
  for (const id of ids) result[id] = [];
  for (const edge of edges) {
    result[edge.sourceNodeId].push(edge);
    result[edge.targetNodeId].push(edge);
  }
  return result;
}

function addLength(sum, edge) {
  const length = edge.minimumLength;
  return Number.isSafeInteger(length) && length > 0 ? sum + length : Infinity;
}

function peelSubtrees(ids, edges) {
  if (ids.length < SUBTREE_PEEL_NODE_THRESHOLD) return { ids, edges, peeled: [], peeledLength: 0 };
  const incident = adjacency(ids, edges);
  const active = new Set(edges.map((edge) => edge.id));
  const remaining = new Set(ids), degree = new Map(ids.map((id) => [id, incident[id].length]));
  const queue = ids.filter((id) => degree.get(id) === 1), peeled = [];
  let peeledLength = 0;
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const id = queue[cursor];
    if (!remaining.has(id) || degree.get(id) === 0) continue;
    const edge = incident[id].find((item) => active.has(item.id));
    const neighbor = otherEnd(edge, id);
    remaining.delete(id); active.delete(edge.id); degree.set(id, 0);
    degree.set(neighbor, degree.get(neighbor) - 1);
    if (degree.get(neighbor) === 1) queue.push(neighbor);
    peeled.push({ nodeId: id, neighborId: neighbor, edge });
    peeledLength = addLength(peeledLength, edge);
  }
  return { ids: ids.filter((id) => remaining.has(id)), edges: edges.filter((edge) => active.has(edge.id)),
    peeled, peeledLength };
}

function initialRanks(ids, edges, capacity) {
  const ranks = new IndexedRanks(ids, capacity);
  let coreLength = 0;
  const incoming = new Array(capacity).fill(0), outgoing = [];
  for (const id of ids) outgoing[id] = [];
  for (const edge of edges) {
    coreLength = addLength(coreLength, edge);
    incoming[edge.targetNodeId]++;
    outgoing[edge.sourceNodeId].push(edge);
  }
  const queue = ids.filter((id) => incoming[id] === 0);
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const id = queue[cursor];
    for (const edge of outgoing[id]) {
      ranks.set(edge.targetNodeId, Math.max(ranks.get(edge.targetNodeId), ranks.get(id) + edge.minimumLength));
      incoming[edge.targetNodeId]--;
      if (incoming[edge.targetNodeId] === 0) queue.push(edge.targetNodeId);
    }
  }
  if (queue.length !== ids.length) throw new PhaseError('p2', 'input-cycle');
  return { ranks, coreLength };
}

function tightDfs(root, incident, ranks, reached, discoveryOrder, tree) {
  tree.clear();
  reached.fill(0);
  reached[root] = 1;
  discoveryOrder.length = 0;
  discoveryOrder.push(root);
  const stack = [{ id: root, next: 0 }];
  while (stack.length) {
    const frame = stack.at(-1), connected = incident[frame.id];
    if (frame.next === connected.length) { stack.pop(); continue; }
    const edge = connected[frame.next++], other = otherEnd(edge, frame.id);
    if (reached[other] === 1 || slack(edge, ranks) !== 0) continue;
    reached[other] = 1;
    discoveryOrder.push(other);
    tree.set(edge.id, edge);
    stack.push({ id: other, next: 0 });
  }
}

function extendTightReach(incident, ranks, reached, discoveryOrder, boundary) {
  const start = discoveryOrder.length;
  // A uniform shift leaves all internal edges unchanged. Seed every
  // newly tight crossing, then flood tight edges outside the old cut.
  for (const edge of boundary) {
    const a = edge.sourceNodeId, b = edge.targetNodeId;
    if (reached[a] === reached[b] || slack(edge, ranks) !== 0) continue;
    const other = reached[a] ? b : a;
    reached[other] = 1;
    discoveryOrder.push(other);
  }
  if (discoveryOrder.length === start) throw new PhaseError('p2', 'tight-tree-progress');
  for (let cursor = start; cursor < discoveryOrder.length; cursor++) {
    const id = discoveryOrder[cursor];
    for (const edge of incident[id]) {
      const other = otherEnd(edge, id);
      if (reached[other]) continue;
      if (slack(edge, ranks) === 0) {
        reached[other] = 1;
        discoveryOrder.push(other);
      } else {
        // Only the first endpoint to join can append this edge. It
        // may become internal later in this flood, before compaction.
        boundary.push(edge);
      }
    }
  }
}

function growTightTree(ids, edges, ranks, signal, coreLength) {
  const incident = adjacency(ids, edges), tree = new Map();
  const reached = new Uint8Array(ids.at(-1) + 1);
  const discoveryOrder = [];
  // During growth the reached tree stays within one simple path of an
  // unchanged rank in [0,L]. Only exact shifts preserve its tight edges.
  const incremental = Number.isSafeInteger(3 * coreLength);
  let boundary;
  // Each extension adds at least one node, so this is bounded by component size.
  for (let extension = 0; extension < ids.length; extension++) {
    checkCancelled(signal);
    if (!boundary) {
      tightDfs(ids[0], incident, ranks, reached, discoveryOrder, tree);
      if (discoveryOrder.length === ids.length) return tree;
      tree.clear();
    } else {
      extendTightReach(incident, ranks, reached, discoveryOrder, boundary);
      if (discoveryOrder.length === ids.length) {
        // New chords can displace earlier DFS edges. Recover the exact
        // original tree and insertion order, independent of flood order.
        boundary.length = 0;
        tightDfs(ids[0], incident, ranks, reached, discoveryOrder, tree);
        if (discoveryOrder.length !== ids.length) throw new PhaseError('p2', 'tight-tree-progress');
        return tree;
      }
    }
    const candidates = boundary ?? edges;
    if (incremental) boundary ??= [];
    let live = 0;
    let entering = null, minimum = Infinity;
    for (const edge of candidates) {
      if (reached[edge.sourceNodeId] === reached[edge.targetNodeId]) continue;
      if (boundary) boundary[live++] = edge;
      const value = slack(edge, ranks);
      if (value < minimum || (value === minimum && entering && edge.id < entering.id)) {
        minimum = value;
        entering = edge;
      }
    }
    if (boundary) boundary.length = live;
    if (!entering) throw new PhaseError('p2', 'disconnected-tight-tree');
    const shift = reached[entering.sourceNodeId] === 1 ? minimum : -minimum;
    for (const id of discoveryOrder) ranks.set(id, ranks.get(id) + shift);
  }
  throw new PhaseError('p2', 'tight-tree-progress');
}

function initialDivergence(ids, edges) {
  const divergence = new Map(ids.map((id) => [id, 0]));
  // Every partial sum is the divergence of a set of vertices. Each
  // positive edge contributes at most once, with sign + or -.
  let total = 0, exact = true;
  for (const edge of edges) {
    total += edge.weight;
    if (!Number.isSafeInteger(edge.weight) || edge.weight <= 0 || !Number.isSafeInteger(total)) exact = false;
    divergence.set(edge.sourceNodeId, divergence.get(edge.sourceNodeId) - edge.weight);
    divergence.set(edge.targetNodeId, divergence.get(edge.targetNodeId) + edge.weight);
  }
  return { baseDivergence: divergence, exact };
}

// One slot per endpoint of the original edge ordinal, including holes
// from peeling. Append in Map order and detach both ends in constant time.
function createTreeLinks(capacity, edgeCount, tree) {
  const first = new Int32Array(capacity).fill(-1), last = new Int32Array(capacity).fill(-1);
  const next = new Int32Array(2 * edgeCount), prev = new Int32Array(2 * edgeCount);
  function append(id, arc) {
    const tail = last[id];
    if (tail === -1) first[id] = arc;
    else next[tail] = arc;
    prev[arc] = tail;
    next[arc] = -1;
    last[id] = arc;
  }
  function detach(id, arc) {
    const left = prev[arc], right = next[arc];
    if (left === -1) first[id] = right;
    else next[left] = right;
    if (right === -1) last[id] = left;
    else prev[right] = left;
  }
  function attach(edge) {
    append(edge.sourceNodeId, 2 * edge.id);
    append(edge.targetNodeId, 2 * edge.id + 1);
  }
  for (const edge of tree.values()) attach(edge);
  return { first, next, replace(leaving, entering) {
    detach(leaving.sourceNodeId, 2 * leaving.id);
    detach(leaving.targetNodeId, 2 * leaving.id + 1);
    attach(entering);
  } };
}

function createTreeState(ids, baseDivergence, tree, edges, exact) {
  const capacity = ids.at(-1) + 1;
  const incremental = exact && edges.length * 2 <= 0x80000000;
  let incident = [];
  for (const id of ids) incident[id] = [];
  const connect = (edge) => {
    incident[edge.sourceNodeId].push(edge);
    incident[edge.targetNodeId].push(edge);
  };
  for (const edge of tree.values()) connect(edge);
  const parent = new Int32Array(capacity), parentEdge = new Array(capacity);
  const index = new Int32Array(capacity), size = new Int32Array(capacity);
  const divergence = new Float64Array(capacity);
  for (const [id, value] of baseDivergence) divergence[id] = value;
  const initial = incremental ? null : divergence.slice();
  const childByEdge = new Int32Array(edges.length);
  const stack = [], order = [];
  let links, markedCut, smallHead, stamp = 0;
  function rebuild(leaving, entering, rechecks) {
    if (leaving && incremental) return exchange(leaving, entering, rechecks);
    if (leaving) {
      for (const id of [leaving.sourceNodeId, leaving.targetNodeId]) {
        incident[id].splice(incident[id].indexOf(leaving), 1);
      }
      connect(entering);
    }
    parent.fill(-1);
    parent[ids[0]] = -2;
    order.length = 0;
    stack.push(ids[0]);
    while (stack.length) {
      const id = stack.pop();
      index[id] = order.length;
      order.push(id);
      for (let i = incident[id].length - 1; i >= 0; i--) {
        const edge = incident[id][i], child = otherEnd(edge, id);
        if (child === parent[id]) continue;
        if (parent[child] !== -1) throw new PhaseError('p2', 'tree-cycle');
        parent[child] = id;
        parentEdge[child] = edge;
        stack.push(child);
      }
    }
    if (order.length !== ids.length) throw new PhaseError('p2', 'tree-not-spanning');
    if (initial) divergence.set(initial);
    size.fill(1);
    for (let i = order.length - 1; i > 0; i--) {
      const id = order[i], edge = parentEdge[id], p = parent[id];
      childByEdge[edge.id] = id;
      size[p] += size[id];
      divergence[p] += divergence[id];
    }
  }
  rebuild();
  // Postorder leaves each child's complete subtree sum in divergence.
  // Only current tree edges have a live child slot. Preserve the edge's
  // orientation when reading the signed cut, including negative zero.
  function cutValue(edge) {
    const child = childByEdge[edge.id];
    return edge.targetNodeId === child ? divergence[child] : -divergence[child];
  }
  function markCut(leaving) {
    if (!incremental) return;
    if (!links) {
      incident = null;
      links = createTreeLinks(capacity, edges.length, tree);
    }
    // Reuse the DFS buffers. Negative stamps never alias the initial
    // nonnegative indices. No old interval is valid after an exchange.
    if (stamp === -0x80000000) { index.fill(0); stamp = 0; }
    stamp--;
    const child = childByEdge[leaving.id];
    const subtree = size[child] * 2 <= ids.length;
    smallHead = (leaving.targetNodeId === child) === subtree;
    const start = subtree ? child : parent[child];
    order.length = 0;
    order.push(start);
    index[start] = stamp;
    for (let cursor = 0; cursor < order.length; cursor++) {
      const id = order[cursor];
      for (let arc = links.first[id]; arc !== -1; arc = links.next[arc]) {
        const edge = edges[arc >>> 1];
        if (edge === leaving) continue;
        const other = otherEnd(edge, id);
        if (index[other] === stamp) continue;
        index[other] = stamp;
        order.push(other);
      }
    }
    if (order.length !== (subtree ? size[child] : ids.length - size[child])) {
      throw new PhaseError('p2', 'tree-not-spanning');
    }
    markedCut = leaving;
  }
  function inHead(id, edge) {
    if (incremental) {
      if (edge !== markedCut) throw new PhaseError('p2', 'stale-tree-cut', [edge.id]);
      return (index[id] === stamp) === smallHead;
    }
    const child = childByEdge[edge.id];
    const inSubtree = index[id] >= index[child] && index[id] < index[child] + size[child];
    return edge.targetNodeId === child ? inSubtree : !inSubtree;
  }
  function exchange(leaving, entering, rechecks) {
    const child = childByEdge[leaving.id];
    const movedSize = size[child], movedFlow = divergence[child];
    const childInHead = leaving.targetNodeId === child;
    const sourceMoves = inHead(entering.sourceNodeId, leaving) === childInHead;
    const targetMoves = inHead(entering.targetNodeId, leaving) === childInHead;
    // The full DFS would see a cycle in the root component, or fail
    // to span the detached component if both endpoints are inside it.
    if (sourceMoves === targetMoves) {
      throw new PhaseError('p2', sourceMoves ? 'tree-not-spanning' : 'tree-cycle');
    }
    const tip = sourceMoves ? entering.sourceNodeId : entering.targetNodeId;
    const target = otherEnd(entering, tip);
    // Transfer the detached subtree between the two root-side paths.
    // A strict ancestor is larger, so the first meeting point is the LCA.
    let from = parent[child], to = target;
    while (from !== to) {
      if (size[from] <= size[to]) {
        size[from] -= movedSize;
        divergence[from] -= movedFlow;
        rechecks?.touch(parentEdge[from]);
        from = parent[from];
      } else {
        size[to] += movedSize;
        divergence[to] += movedFlow;
        rechecks?.touch(parentEdge[to]);
        to = parent[to];
      }
    }
    // Reverse the detached path. Each new subtree is the entire moved
    // side minus the preceding vertex's *old* subtree.
    let id = tip, newParent = target, newEdge = entering, excludedSize = 0, excludedFlow = 0;
    for (;;) {
      const oldParent = parent[id], oldEdge = parentEdge[id], oldSize = size[id], oldFlow = divergence[id];
      parent[id] = newParent;
      parentEdge[id] = newEdge;
      childByEdge[newEdge.id] = id;
      size[id] = movedSize - excludedSize;
      divergence[id] = movedFlow - excludedFlow;
      rechecks?.touch(newEdge);
      if (id === child) break;
      excludedSize = oldSize;
      excludedFlow = oldFlow;
      newParent = id;
      newEdge = oldEdge;
      id = oldParent;
    }
    links.replace(leaving, entering);
    markedCut = undefined;
  }
  function smallSide() {
    return { ids: order, head: smallHead };
  }
  return { incremental, markCut, inHead, cutValue, rebuild, smallSide };
}

// Keep a live Map cursor. Its unseen suffix includes every new or reinserted
// edge. A skipped prefix edge stays nonnegative unless exchange touches its
// child flow or reverses its orientation. Revisit only those slots, in order.
function createLeavingSearch(tree, edges, iterationLimit) {
  const capacity = tree.size + iterationLimit - 1;
  const cursor = tree.values();
  const position = new Uint32Array(edges.length), ordinal = new Uint32Array(capacity);
  const dirty = new Uint32Array(Math.ceil(capacity / 32));
  let used = 0, first = dirty.length;
  function touch(edge) {
    const slot = position[edge.id] - 1;
    if (slot < 0) return;
    const word = slot >>> 5;
    dirty[word] |= 1 << (slot & 31);
    if (word < first) first = word;
  }
  function find(cutValue) {
    while (first * 32 < used) {
      const bits = dirty[first];
      if (!bits) { first++; continue; }
      const slot = first * 32 + 31 - Math.clz32(bits & -bits);
      dirty[first] = bits & (bits - 1);
      const changed = edges[ordinal[slot]];
      if (cutValue(changed) < NEGATIVE_CUT_TOLERANCE) {
        position[changed.id] = 0;
        return changed;
      }
    }
    for (;;) {
      const item = cursor.next();
      if (item.done) return;
      const unseen = item.value;
      if (cutValue(unseen) < NEGATIVE_CUT_TOLERANCE) return unseen;
      ordinal[used] = unseen.id;
      position[unseen.id] = ++used;
    }
  }
  return { touch, find };
}

// Keep original ordinals even when peeling leaves holes. Fill backwards
// using the exclusive ends as cursors, leaving each range in edge order.
function coreAdjacency(capacity, coreEdges) {
  const offsets = new Uint32Array(capacity + 1);
  const ordinals = new Uint32Array(2 * coreEdges.length);
  for (const edge of coreEdges) {
    offsets[edge.sourceNodeId]++;
    offsets[edge.targetNodeId]++;
  }
  for (let id = 1; id <= capacity; id++) offsets[id] += offsets[id - 1];
  for (let i = coreEdges.length - 1; i >= 0; i--) {
    const edge = coreEdges[i];
    ordinals[--offsets[edge.sourceNodeId]] = edge.id;
    ordinals[--offsets[edge.targetNodeId]] = edge.id;
  }
  return { offsets, ordinals };
}

function shouldUseAdjacency(degree, edgeCount) {
  // BHT dual-path measurements put indexed reads near three sequential
  // reads on the costlier cuts. Decide before visiting any incident edges.
  const indexedReadCost = 3;
  return degree * indexedReadCost < edgeCount;
}

function findEntering(state, leaving, ranks, edges, coreEdges, index) {
  let entering = null, minimum = Infinity;
  // Only the leaving tree edge crosses this cut, and it points into the
  // head. Every edge going from head to tail is already outside the tree.
  if (index) {
    const { ids, head } = state.smallSide();
    const { offsets, ordinals } = index;
    let degree = 0;
    for (const id of ids) degree += offsets[id + 1] - offsets[id];
    if (shouldUseAdjacency(degree, coreEdges.length)) {
      for (const id of ids) {
        for (let i = offsets[id]; i < offsets[id + 1]; i++) {
          const edge = edges[ordinals[i]];
          if ((edge.sourceNodeId === id) !== head || state.inHead(otherEnd(edge, id), leaving) === head) continue;
          const value = slack(edge, ranks);
          // A later vertex may own an earlier edge, even at zero slack.
          if (value < minimum || (value === minimum && entering && edge.id < entering.id)) {
            entering = edge;
            minimum = value;
          }
        }
      }
      return { entering, minimum };
    }
  }
  for (const edge of coreEdges) {
    if (!state.inHead(edge.sourceNodeId, leaving) || state.inHead(edge.targetNodeId, leaving)) continue;
    const value = slack(edge, ranks);
    if (value < minimum) { entering = edge; minimum = value; }
  }
  return { entering, minimum };
}

// L bounds every simple path, including peeled branches. During tight-tree
// growth each shift connects the reached side to an unshifted rank in [0,L],
// so all ranks stay in [-L,2L]. On a spanning tight tree slack is at most L.
// Allow L per pivot and another L for restoring leaves before normalization.
function canTranslateRanks(length, iterationLimit) {
  return Number.isSafeInteger(iterationLimit) && iterationLimit >= 0
    && Number.isSafeInteger((iterationLimit + 3) * length);
}

function shiftRanks(state, leaving, ranks, ids, minimum, translate) {
  if (minimum === 0) return;
  if (translate) {
    // Subtracting the shift from the tail differs from adding it to
    // the head only by a global translation, removed before balancing.
    const side = state.smallSide();
    const delta = side.head ? minimum : -minimum;
    for (const id of side.ids) ranks.set(id, ranks.get(id) + delta);
  } else {
    for (const id of ids) {
      if (state.inHead(id, leaving)) ranks.set(id, ranks.get(id) + minimum);
    }
  }
}

function balance(ids, edges, ranks, previousProfile, observed) {
  const incident = adjacency(ids, edges), count = [];
  for (const rank of ranks.values()) count[rank] = (count[rank] ?? 0) + 1;
  for (let i = 0; i < count.length; i++) count[i] = (count[i] ?? 0) + (previousProfile[i] ?? 0);
  const shifts = observed ? [] : undefined;
  for (const id of ids) {
    const incoming = incident[id].filter((edge) => edge.targetNodeId === id);
    const outgoing = incident[id].filter((edge) => edge.sourceNodeId === id);
    // Weighted equality is required for objective preservation when priorities differ.
    if (incoming.reduce((sum, edge) => sum + edge.weight, 0)
      !== outgoing.reduce((sum, edge) => sum + edge.weight, 0)) continue;
    let lower = 0, upper = count.length - 1;
    for (const edge of incoming) lower = Math.max(lower, ranks.get(edge.sourceNodeId) + edge.minimumLength);
    for (const edge of outgoing) upper = Math.min(upper, ranks.get(edge.targetNodeId) - edge.minimumLength);
    const from = ranks.get(id);
    let to = from;
    for (let rank = lower; rank <= upper; rank++) if (count[rank] < count[to]) to = rank;
    if (to !== from) { count[from]--; count[to]++; ranks.set(id, to); shifts?.push({ nodeId: id, from, to }); }
  }
  return shifts;
}

// Independent tight-tree simplex formulation, following the pinned ELK objective and
// first-negative / first-minimum policies. Cut values use subtree divergence sums.
function optimizeIndexedRanks(nodeIds, componentEdges, options, previousProfile = [], { signal, observe } = {}) {
  const ids = [...nodeIds].sort(compareIds), edges = [...componentEdges].sort((a, b) => compareIds(a.id, b.id));
  checkCancelled(signal);
  const reduced = peelSubtrees(ids, edges);
  const { ranks, coreLength } = initialRanks(reduced.ids, reduced.edges, ids.length);
  const observed = observe !== false;
  const initial = observed ? [...ranks].map(([nodeId, rank]) => ({ nodeId, rank })) : undefined;
  const tree = growTightTree(reduced.ids, reduced.edges, ranks, signal, coreLength);
  const iterationLimit = options.thoroughness * 4 * Math.floor(Math.sqrt(ids.length));
  const pivots = observed ? [] : undefined;
  let pivotCount = 0, zeroShiftCount = 0;
  const { baseDivergence, exact } = initialDivergence(reduced.ids, reduced.edges);
  const state = createTreeState(reduced.ids, baseDivergence, tree, edges, exact);
  const translate = state.incremental && canTranslateRanks(coreLength + reduced.peeledLength, iterationLimit);
  let index, rechecks;
  while (true) {
    checkCancelled(signal);
    let leaving;
    // Allocate only after the first real pivot. At most one new slot per
    // remaining exchange, so capacity is below twice the initial tree size.
    if (pivotCount === 1 && state.incremental && Number.isSafeInteger(iterationLimit)
      && iterationLimit > 1 && iterationLimit <= tree.size) {
      rechecks = createLeavingSearch(tree, edges, iterationLimit);
    }
    if (rechecks) leaving = rechecks.find(state.cutValue);
    else {
      for (const edge of tree.values()) {
        if (state.cutValue(edge) < NEGATIVE_CUT_TOLERANCE) { leaving = edge; break; }
      }
    }
    if (!leaving) break;
    // Like the pinned upstream bounded loop, retain the feasible tight-tree
    // solution at the budget. Do not claim optimality while negative cuts remain.
    if (pivotCount >= iterationLimit) break;
    state.markCut(leaving);
    // The incremental tree already requires 2 * original edge count to
    // fit with a signed sentinel. Both endpoint offsets and IDs fit here.
    if (state.incremental && !index) index = coreAdjacency(ids.length, reduced.edges);
    const { entering, minimum } = findEntering(state, leaving, ranks, edges, reduced.edges, index);
    if (!entering) throw new PhaseError('p2', 'negative-cut-without-entering-edge', [leaving.id]);
    shiftRanks(state, leaving, ranks, reduced.ids, minimum, translate);
    pivotCount++;
    if (minimum === 0) zeroShiftCount++;
    if (pivots) {
      pivots.push({ leaveEdgeId: leaving.id, enterEdgeId: entering.id,
        cutValue: state.cutValue(leaving), shift: minimum });
    }
    tree.delete(leaving.id); tree.set(entering.id, entering);
    state.rebuild(leaving, entering, rechecks);
  }
  const balancingOrder = [...reduced.ids];
  for (const { nodeId, neighborId, edge } of [...reduced.peeled].reverse()) {
    ranks.set(nodeId, ranks.get(neighborId) + (edge.targetNodeId === nodeId ? edge.minimumLength : -edge.minimumLength));
    balancingOrder.push(nodeId);
  }
  let minimumRank = Infinity;
  for (const rank of ranks.values()) minimumRank = Math.min(minimumRank, rank);
  for (const [id, rank] of ranks) ranks.set(id, rank - minimumRank);
  const balancing = options.balanceLayers ? balance(balancingOrder, edges, ranks, previousProfile, observed) : [];
  const objectiveWeightedSpan = edges.reduce((sum, edge) => sum + edge.weight
    * (ranks.get(edge.targetNodeId) - ranks.get(edge.sourceNodeId)), 0);
  // The last permitted exchange may remove the final negative cut.
  // Always inspect the resulting tree, including on the unobserved path.
  const cutValues = observed ? [] : undefined;
  let negativeCutCount = 0;
  for (const edge of tree.values()) {
    const cutValue = state.cutValue(edge);
    if (cutValue < NEGATIVE_CUT_TOLERANCE) negativeCutCount++;
    cutValues?.push({ edgeId: edge.id, cutValue });
  }
  const optimal = negativeCutCount === 0;
  const summary = { objectiveWeightedSpan, iterationLimit, optimal, termination: optimal ? 'optimal' : 'iteration-limit',
    pivotCount, zeroShiftCount, negativeCutCount };
  const evidence = observed ? { nodeIds: ids, initialRanks: initial, ...summary, treeEdges: [...tree.keys()],
    cutValues, pivots, peeledNodeIds: reduced.peeled.map((item) => item.nodeId), balancing } : summary;
  return { ranks, evidence };
}

// Canonical ordering is established before interning. Integer identities only
// replace repeated hashing of external IDs; all simplex choices remain intact.
export function optimizeRanks(nodeIds, componentEdges, options, previousProfile = [], { signal, observe } = {}) {
  checkCancelled(signal);
  const ids=[...nodeIds].sort(compareIds);
  const edges=[...componentEdges].sort((a,b)=>compareIds(a.id,b.id));
  const nodeIndex=new Map(ids.map((id,index)=>[id,index]));
  const indexedEdges=edges.map((edge,index)=>({...edge,id:index,
    sourceNodeId:nodeIndex.get(edge.sourceNodeId),targetNodeId:nodeIndex.get(edge.targetNodeId)}));
  let result;
  try {
    result=optimizeIndexedRanks(ids.map((_,index)=>index),indexedEdges,options,previousProfile,{signal,observe});
  } catch(error) {
    if(error instanceof PhaseError && error.diagnostic.entityIds.length) {
      throw new PhaseError(error.diagnostic.phase,error.diagnostic.invariant,
        error.diagnostic.entityIds.map((index)=>edges[index].id),error.diagnostic.detail);
    }
    throw error;
  }
  const ranks = new Map([...result.ranks].map(([index, rank]) => [ids[index], rank]));
  const evidence = result.evidence;
  const converted = observe === false ? evidence : { ...evidence,
    nodeIds:evidence.nodeIds.map((index)=>ids[index]),
    initialRanks:evidence.initialRanks.map((entry)=>({...entry,nodeId:ids[entry.nodeId]})),
    treeEdges:evidence.treeEdges.map((index)=>edges[index].id),
    cutValues:evidence.cutValues.map((entry)=>({...entry,edgeId:edges[entry.edgeId].id})),
    pivots:evidence.pivots.map((entry)=>({...entry,leaveEdgeId:edges[entry.leaveEdgeId].id,
      enterEdgeId:edges[entry.enterEdgeId].id})),
    peeledNodeIds:evidence.peeledNodeIds.map((index)=>ids[index]),
    balancing:evidence.balancing.map((entry)=>({...entry,nodeId:ids[entry.nodeId]})) };
  return { ranks, evidence: converted };
}
