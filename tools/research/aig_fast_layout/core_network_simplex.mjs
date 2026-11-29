/**
 * Independent integer network-simplex implementation for difference constraints.
 * Algorithm reference: Graphviz 16.1.0, commit
 * e41c710710be080ad37af1b51c6e2f8beffa9ee5, lib/common/ns.c:
 * init_rank, feasible_tree, leave_edge, enter_edge, update, LR_balance.
 * Upstream source: https://gitlab.com/graphviz/graphviz/-/blob/16.1.0/lib/common/ns.c
 * Upstream copyright AT&T Intellectual Property; upstream license EPL-2.0:
 * https://www.eclipse.org/legal/epl-2.0/
 * No upstream source code is copied or translated here. This implementation
 * derives initial cut costs from subtree sums of objective coefficients, then
 * updates the entering-edge cycle and invalidated DFS paths incrementally.
 * A full-rebuild mode remains available as a diagnostic cross-check.
 */
export const NETWORK_SIMPLEX_DEFAULTS = Object.freeze({ balance: "lr", maxPivots: 10000,
  maxWork: 50000000, maxSearchWork: 30000000, searchSize: 30, metadataPolicy: "incremental", checkpointPolicy: "dirty",
  traversalPolicy: "canonical", sourceRangePolicy: "postorder" });

export class NetworkSimplexError extends Error {
  constructor(code, message, context = {}, cause) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "NetworkSimplexError"; this.code = code;
    this.diagnostic = { code, ...context };
  }
}

/**
 * Minimize sum(weight * (x[target]-x[source])) subject to each difference
 * being >= minLen. IDs are strings; weights/minLen are nonnegative integers.
 * A fully supplied feasible initialRank vector is honored. Zero-length SCCs
 * are contracted; any positive-length edge inside an SCC proves infeasibility.
 * Components have independent translation freedom, normalized to minimum zero.
 * Search truncation returns a complete best feasible snapshot; hard work/tick
 * errors propagate. All returned coordinates and the objective are safe integers.
 */
export function solveNetworkSimplex(problem, requested = {}) {
  const options = { ...NETWORK_SIMPLEX_DEFAULTS, ...requested };
  let phase = "options", work = 0, searchWork = 0, searching = false, effectiveSearchWorkLimit = options.maxSearchWork;
  const quota = Symbol("network simplex search quota");
  const fail = (code, message, context = {}) => { throw new NetworkSimplexError(code, message, { phase, work, ...context }); };
  for (const key of ["maxPivots", "maxWork", "maxSearchWork", "searchSize"]) {
    if (!Number.isSafeInteger(options[key]) || options[key] < 0) fail("AIG_NS_OPTIONS", `Invalid ${key}`, { key });
  }
  if (!options.maxWork || !options.searchSize || !["none", "lr"].includes(options.balance) ||
    !["incremental", "rebuild"].includes(options.metadataPolicy) ||
    !["dirty", "full"].includes(options.checkpointPolicy) ||
    !["canonical", "source"].includes(options.traversalPolicy) ||
      !["preorder", "postorder"].includes(options.sourceRangePolicy) ||
    (options.tick !== undefined && typeof options.tick !== "function") ||
    (options.getSearchWorkLimit !== undefined && typeof options.getSearchWorkLimit !== "function")) fail("AIG_NS_OPTIONS", "Invalid network-simplex options");
  const tick = (amount = 1) => {
    // Caller-owned overall limits win over our recoverable search quota.
    options.tick?.(amount); work += amount;
    if (work > options.maxWork) fail("AIG_NS_WORK_BUDGET", "Network-simplex hard work budget exceeded", { limit: options.maxWork });
    if (searching) { searchWork += amount; if (searchWork > effectiveSearchWorkLimit) throw quota; }
  };
  const integer = (value, context) => {
    if (!Number.isSafeInteger(value)) fail("AIG_NS_ARITHMETIC", "Integer arithmetic exceeds the safe range", context);
    return value;
  };
  const snapshot = ranks => { tick(ranks.length); return Float64Array.from(ranks); };
  const phaseWork = {}, begin = name => { phase = name; phaseWork[name] = work; };
  begin("normalize");
  if (!problem || !Array.isArray(problem.nodes) || !Array.isArray(problem.edges)) fail("AIG_NS_INPUT", "Expected node and edge arrays");
  const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
  const sourceTraversal = options.traversalPolicy === "source";
  const sourcePostorder = sourceTraversal && options.sourceRangePolicy === 'postorder';
  const arrange = (items, kind) => {
    if (!sourceTraversal) {
      tick(items.length * Math.ceil(Math.log2(items.length + 1)));
      return [...items].sort((a, b) => compare(a?.id, b?.id));
    }
    const ordered = new Array(items.length);
    for (const item of items) {
      tick(); const sequence = item?.sequence;
      if (!Number.isSafeInteger(sequence) || sequence < 0 || sequence >= items.length || ordered[sequence] !== undefined) {
        fail("AIG_NS_SEQUENCE", "Source traversal requires a complete unique sequence", { kind, sequence });
      }
      ordered[sequence] = item;
    }
    return ordered;
  };
  const originalNodes = arrange(problem.nodes, "node"), originalEdges = arrange(problem.edges, "edge");
  const ids = new Map(), edgeIds = new Set();
  const incoming = originalNodes.map(() => []), outgoing = originalNodes.map(() => []);
  for (let i = 0; i < originalNodes.length; i++) {
    tick(); const node = originalNodes[i];
    if (!node || typeof node.id !== "string" || !node.id || ids.has(node.id)) fail("AIG_NS_NODE_ID", "Missing or duplicate node ID", { id: node?.id });
    if (node.initialRank !== undefined && !Number.isSafeInteger(node.initialRank)) fail("AIG_NS_INITIAL_RANK", "Initial ranks must be safe integers", { nodeId: node.id });
    ids.set(node.id, i);
  }
  const originals = originalEdges.map((edge, index) => {
    tick();
    if (!edge || typeof edge.id !== "string" || !edge.id || edgeIds.has(edge.id)) fail("AIG_NS_EDGE_ID", "Missing or duplicate edge ID", { id: edge?.id });
    edgeIds.add(edge.id);
    if (!ids.has(edge.source) || !ids.has(edge.target)) fail("AIG_NS_MISSING_NODE", "Constraint references an absent node", { edgeId: edge.id });
    if (![edge.minLen, edge.weight].every(value => Number.isSafeInteger(value) && value >= 0)) fail("AIG_NS_CONSTRAINT", "minLen and weight must be nonnegative safe integers", { edgeId: edge.id });
    const record = { id: edge.id, source: ids.get(edge.source), target: ids.get(edge.target), minLen: edge.minLen, weight: edge.weight };
    outgoing[record.source].push(index); incoming[record.target].push(index);
    return record;
  });
  begin("feasibility");
  // Coordinate auxiliary graphs are DAGs. Verify that once and retain their
  // canonical arrays directly; SCC discovery/condensation is needed only for
  // the general zero-length-cycle boundary, not every large acyclic problem.
  const topological = topologicalOrder(originalNodes.length, originals, incoming, outgoing, tick);
  const acyclic = topological.length === originalNodes.length;
  let components;
  if (acyclic) { tick(originalNodes.length); components = originalNodes.map((_, index) => [index]); }
  else {
    components = stronglyConnected(originalNodes.length, originals, incoming, outgoing, tick);
    tick(components.length * Math.ceil(Math.log2(components.length + 1)));
    components.sort((a, b) => a[0] - b[0]);
  }
  const contracted = new Int32Array(originalNodes.length);
  components.forEach((members, index) => members.forEach(node => { tick(); contracted[node] = index; }));
  const count = components.length, edges = acyclic ? originals : [],
    ins = acyclic ? incoming : Array.from({ length: count }, () => []), outs = acyclic ? outgoing : Array.from({ length: count }, () => []);
  if (acyclic) for (const edge of edges) { tick(); edge.inTree = false; }
  else {
    for (const edge of originals) {
      tick(); const source = contracted[edge.source], target = contracted[edge.target];
      if (source === target) {
        if (edge.minLen > 0) fail("AIG_NS_INFEASIBLE", "Positive-length constraint belongs to a directed cycle", { edgeId: edge.id });
        continue;
      }
      const index = edges.length;
      edges.push({ ...edge, source, target, inTree: false }); outs[source].push(index); ins[target].push(index);
    }
  }
  const ranks = new Float64Array(count);
  let usedInitialRanks = originalNodes.every(node => node.initialRank !== undefined);
  if (usedInitialRanks) {
    for (const edge of originals) {
      tick(); const length = integer(originalNodes[edge.target].initialRank - originalNodes[edge.source].initialRank, { edgeId: edge.id });
      if (length < edge.minLen) usedInitialRanks = false;
    }
  }
  if (usedInitialRanks) components.forEach((members, index) => { tick(); ranks[index] = originalNodes[members[0]].initialRank; });
  else {
    const queue = acyclic ? topological : topologicalOrder(count, edges, ins, outs, tick);
    for (const node of queue) {
      tick();
      for (const index of outs[node]) {
        tick(); const edge = edges[index];
        ranks[edge.target] = Math.max(ranks[edge.target], integer(ranks[node] + edge.minLen, { edgeId: edge.id }));
      }
    }
    if (queue.length !== count) fail("AIG_NS_INTERNAL", "SCC contraction did not produce an acyclic constraint graph");
  }
  const slack = edge => integer(ranks[edge.target] - ranks[edge.source] - edge.minLen, { edgeId: edge.id });
  const objective = values => {
    let total = 0;
    for (const edge of edges) { tick(); const length = integer(values[edge.target] - values[edge.source], { edgeId: edge.id });
      if (length < edge.minLen) fail("AIG_NS_FEASIBILITY", "A coordinate violates a difference constraint", { edgeId: edge.id, length, minLen: edge.minLen });
      total = integer(total + integer(edge.weight * length, { edgeId: edge.id }), { operation: "objective" }); }
    return total;
  };
  const initialObjective = objective(ranks);
  let bestObjective = initialObjective, best = snapshot(ranks), bestPivot = 0;
  begin("tight-tree");
  const sets = new NodeSets(count, tick), tree = [];
  const addTree = index => { edges[index].inTree = true; tree.push(index); };
  let initialRoots = null;
  if (sourceTraversal) {
    initialRoots = [];
    const seen = new Uint8Array(count);
    // ns.c tight_subtree_search: node sequence, in-edges before out-edges,
    // recursive discovery order. Use an explicit stack and direct initial
    // component membership instead of repeated per-edge union/find calls.
    for (let root = 0; root < count; root++) {
      tick(); if (seen[root]) continue;
      initialRoots.push(root); seen[root] = 1;
      const stack = [{ node: root, next: 0 }];
      while (stack.length) {
        tick(); const frame = stack.at(-1), a = ins[frame.node], b = outs[frame.node];
        if (frame.next === a.length + b.length) { stack.pop(); continue; }
        const position = frame.next++, index = position < a.length ? a[position] : b[position - a.length];
        const edge = edges[index], other = edge.source === frame.node ? edge.target : edge.source;
        if (edge.inTree || seen[other] || slack(edge)) continue;
        addTree(index); seen[other] = 1;
        sets.parent[other] = root; sets.members[root].push(other); sets.members[other] = null;
        stack.push({ node: other, next: 0 });
      }
    }
  } else for (let index = 0; index < edges.length; index++) {
    tick(); const edge = edges[index];
    if (!slack(edge) && sets.find(edge.source) !== sets.find(edge.target)) { sets.merge(edge.source, edge.target); addTree(index); }
  }
  const heap = new MinHeap(tick);
  if (initialRoots) for (const root of initialRoots) { tick(); heap.push({ root, size: sets.members[root].length }); }
  else for (let node = 0; node < count; node++) if (sets.find(node) === node) heap.push({ root: node, size: sets.members[node].length });
  let tightTreeMerges = 0;
  while (heap.length) {
    const item = heap.pop(), root = sets.find(item.root);
    if (root !== item.root || sets.members[root].length !== item.size) continue;
    if (sourceTraversal && item.size === count) continue;
    let selected = -1, leastSlack = Infinity;
    for (const node of sets.members[root]) for (const indices of [outs[node], ins[node]]) for (const index of indices) {
      tick(); const edge = edges[index];
      if (sets.find(edge.source) === sets.find(edge.target)) continue;
      const amount = slack(edge);
      if (amount < leastSlack || (amount === leastSlack && index < selected)) { selected = index; leastSlack = amount; }
    }
    if (selected < 0) continue; // The entire weak component is now one tight tree.
    const edge = edges[selected], delta = sets.find(edge.source) === root ? leastSlack : -leastSlack;
    for (const node of sets.members[root]) { tick(); ranks[node] = integer(ranks[node] + delta, { operation: "tight-tree shift" }); }
    addTree(selected); const merged = sets.merge(edge.source, edge.target); tightTreeMerges++;
    heap.push({ root: merged, size: sets.members[merged].length });
  }
  const balance = new Float64Array(count);
  for (const edge of edges) { tick(); balance[edge.source] = integer(balance[edge.source] - edge.weight, { operation: "node balance" });
    balance[edge.target] = integer(balance[edge.target] + edge.weight, { operation: "node balance" }); }
  let metadata = treeMetadata(count, edges, tree, balance, tick, integer, sourceTraversal, sourcePostorder, ins, outs), currentObjective = objective(ranks);
  const tightTreeObjective = currentObjective;
  if (currentObjective <= bestObjective) { const copy = snapshot(ranks); best = copy; bestObjective = currentObjective; }
  // The recovery image is separate from the mutable simplex state. A complete
  // pivot changes only a subtree's ranks; copying every rank after every pivot
  // turns local exchanges into O(V) work even when their slack is zero.
  const dirtyCoordinates = new Set();
  if (options.checkpointPolicy === "dirty" && currentObjective > bestObjective) {
    for (let node = 0; node < count; node++) { tick(); if (ranks[node] !== best[node]) dirtyCoordinates.add(node); }
  }
  const checkpointStats = { checkpointCommits: 0, checkpointCopiedCoordinates: 0, checkpointWork: 0,
    shiftedCoordinates: 0, maximumDirtyCoordinates: dirtyCoordinates.size };
  let pivots = 0, zeroSlackPivots = 0, balanceMoves = 0, cursor = 0, optimal = false, truncated = false, truncationReason = null;
  const metadataStats = { metadataRebuilds: 1, incrementalCutUpdates: 0, incrementalDfsNodes: 0, reusedDfsSubtrees: 0 };
  const remember = candidatePivot => {
    if (currentObjective <= bestObjective) {
      if (options.checkpointPolicy === "full") {
        const copy = snapshot(ranks); best = copy;
        checkpointStats.checkpointCopiedCoordinates += count; checkpointStats.checkpointWork += count;
      } else {
        // Prepay the whole commit BEFORE changing the recovery image. Quota or
        // caller failures therefore leave the previous feasible image intact;
        // the synchronous, already charged loop cannot yield a partial image.
        tick(dirtyCoordinates.size);
        checkpointStats.checkpointCopiedCoordinates += dirtyCoordinates.size;
        checkpointStats.checkpointWork += dirtyCoordinates.size;
        for (const node of dirtyCoordinates) best[node] = ranks[node];
        dirtyCoordinates.clear();
      }
      bestObjective = currentObjective; bestPivot = candidatePivot; checkpointStats.checkpointCommits++;
    }
  };
  const leave = () => {
    let selected = -1, negatives = 0;
    for (let step = 0; step < tree.length; step++) {
      tick(); const slot = cursor;
      if (!sourceTraversal) cursor = (cursor + 1) % tree.length;
      const index = tree[slot];
      if (metadata.cuts[index] < 0) {
        if (selected < 0 || metadata.cuts[index] < metadata.cuts[tree[selected]] ||
          (!sourceTraversal && metadata.cuts[index] === metadata.cuts[tree[selected]] && index < tree[selected])) selected = slot;
        if (++negatives >= options.searchSize) break;
      }
      if (sourceTraversal) cursor = (cursor + 1) % tree.length;
    }
    return selected;
  };
  const enter = leaving => {
    const child = metadata.child[leaving], edge = edges[leaving], sign = edge.target === child ? 1 : -1;
    const low = metadata.tin[child], high = metadata.tout[child];
    let selected = -1, leastSlack = Infinity;
    if (sourceTraversal) {
      const pending = [child], flat = metadata.flatTree, offsets = sign > 0 ? flat.inOffset : flat.outOffset,
        counts = sign > 0 ? flat.inCount : flat.outCount, peers = sign > 0 ? flat.inPeers : flat.outPeers;
      while (pending.length) {
        tick(); const node = pending.pop();
        for (const index of sign > 0 ? outs[node] : ins[node]) {
          tick(); const candidate = edges[index], other = sign > 0 ? candidate.target : candidate.source;
          if (!candidate.inTree) {
            const entry = nodePosition(metadata, other);
            if (entry >= low && entry < high) continue;
            const amount = slack(candidate);
            if (selected < 0 || amount < leastSlack) { selected = index; leastSlack = amount; }
          } else if (metadata.parent[other] === node) pending.push(other);
        }
        const offset = offsets[node];
        for (let position = 0; position < counts[node]; position++) {
          tick(); if (leastSlack <= 0) break;
          const other = peers[offset + position];
          if (metadata.parent[other] === node) pending.push(other);
        }
      }
      return { selected, amount: leastSlack, child, sign };
    }
    for (let position = low; position < high; position++) {
      tick(); const node = metadata.order[position];
      for (const index of sign > 0 ? outs[node] : ins[node]) {
        tick(); const candidate = edges[index];
        if (candidate.inTree) continue;
        const other = sign > 0 ? candidate.target : candidate.source, entry = nodePosition(metadata, other);
        if (entry >= low && entry < high) continue;
        const amount = slack(candidate);
        if (amount < leastSlack || (amount === leastSlack && index < selected)) { selected = index; leastSlack = amount; }
      }
    }
    return { selected, amount: leastSlack, child, sign };
  };
  const shift = (child, delta) => {
    for (let position = metadata.tin[child]; position < metadata.tout[child]; position++) {
      tick(options.checkpointPolicy === "dirty" ? 2 : 1);
      const node = metadata.order[position]; ranks[node] = integer(ranks[node] + delta, { operation: "subtree shift" });
      checkpointStats.shiftedCoordinates++;
      if (options.checkpointPolicy === "dirty") {
        dirtyCoordinates.add(node);
        checkpointStats.maximumDirtyCoordinates = Math.max(checkpointStats.maximumDirtyCoordinates, dirtyCoordinates.size);
      }
    }
  };
  // The pipeline owner may reserve work for final validation, coordinate
  // commit and routing using the actual remaining shared budget. Consult it
  // once, after required feasible-tree initialization, and never raise the
  // caller's requested search ceiling. Callback errors retain their identity.
  const ownerSearchWorkLimit = options.getSearchWorkLimit?.();
  if (options.getSearchWorkLimit !== undefined) {
    if (!Number.isSafeInteger(ownerSearchWorkLimit) || ownerSearchWorkLimit < 0) {
      fail("AIG_NS_OPTIONS", "getSearchWorkLimit must return a nonnegative safe integer", { key: "getSearchWorkLimit" });
    }
    effectiveSearchWorkLimit = Math.min(options.maxSearchWork, ownerSearchWorkLimit);
  }
  begin("search"); searching = true;
  try {
    while (true) {
      const slot = leave();
      if (slot < 0) { optimal = true; break; }
      if (pivots >= options.maxPivots) { truncated = true; truncationReason = "maxPivots"; break; }
      const leaving = tree[slot], entering = enter(leaving), cut = metadata.cuts[leaving];
      if (entering.selected < 0) fail("AIG_NS_INTERNAL", "A negative tree cut has no limiting entering edge", { edgeId: edges[leaving].id, cut });
      if (entering.amount) shift(entering.child, entering.sign * entering.amount);
      currentObjective = integer(currentObjective + integer(cut * entering.amount, { operation: "pivot objective" }), { operation: "pivot objective" });
      if (options.metadataPolicy === "incremental") {
        updateTreeMetadata(metadata, edges, tree, slot, entering.selected, tick, integer, fail, metadataStats);
      } else {
        edges[leaving].inTree = false; edges[entering.selected].inTree = true; tree[slot] = entering.selected;
        metadata = treeMetadata(count, edges, tree, balance, tick, integer, sourceTraversal, sourcePostorder, ins, outs); metadataStats.metadataRebuilds++;
      }
      remember(pivots + 1); pivots++;
      if (!entering.amount) zeroSlackPivots++;
    }
    if (optimal && currentObjective !== bestObjective) fail("AIG_NS_INTERNAL", "Optimal tree objective disagrees with the best feasible solution", { currentObjective, bestObjective });
    if (options.balance === "lr") {
      begin("balance");
      for (const index of tree) {
        tick(); if (metadata.cuts[index] !== 0) continue;
        const candidate = enter(index);
        if (candidate.selected < 0 || candidate.amount <= 1) continue;
        shift(candidate.child, candidate.sign * Math.floor(candidate.amount / 2));
        remember(pivots); balanceMoves++;
      }
    }
  } catch (error) {
    if (error !== quota) throw error;
    truncated = true; truncationReason ||= "maxSearchWork";
  } finally { searching = false; }
  begin("finalize");
  const minima = new Map();
  for (let node = 0; node < count; node++) { tick(); const root = sets.find(node); minima.set(root, Math.min(minima.get(root) ?? Infinity, best[node])); }
  for (let node = 0; node < count; node++) { tick(); best[node] = integer(best[node] - minima.get(sets.find(node)), { operation: "normalize component" }); }
  const verifiedObjective = objective(best);
  if (verifiedObjective !== bestObjective) fail("AIG_NS_INTERNAL", "Returned objective does not match feasible coordinates", { verifiedObjective, bestObjective });
  const coordinates = originalNodes.map((node, index) => { tick(); return { id: node.id, x: best[contracted[index]] }; });
  const phaseEntries = Object.entries(phaseWork), workByPhase = {};
  phaseEntries.forEach(([name, start], index) => { workByPhase[name] = (phaseEntries[index + 1]?.[1] ?? work) - start; });
  return { coordinates, objective: verifiedObjective, pivots, optimal, truncated, truncationReason,
    stats: { nodes: originalNodes.length, constraints: originals.length, contractedNodes: count,
      zeroLengthSccs: components.filter(members => members.length > 1).length,
      weakComponents: minima.size, treeEdges: tree.length, tightTreeMerges, usedInitialRanks,
      initialObjective, tightTreeObjective, bestPivot, zeroSlackPivots, balanceMoves,
      work, workByPhase, searchWork, searchWorkLimit: effectiveSearchWorkLimit,
      requestedSearchWorkLimit: options.maxSearchWork, ownerSearchWorkLimit: ownerSearchWorkLimit ?? null, maxPivots: options.maxPivots,
      balance: options.balance, acyclicFastPath: acyclic, metadataPolicy: options.metadataPolicy, ...metadataStats,
      checkpointPolicy: options.checkpointPolicy, traversalPolicy: options.traversalPolicy,
      rangePolicy: sourcePostorder ? 'postorder' : 'preorder', ...checkpointStats } };
}

function topologicalOrder(count, edges, incoming, outgoing, tick) {
  const pending = incoming.map(list => list.length), queue = [];
  for (let node = 0; node < count; node++) { tick(); if (!pending[node]) queue.push(node); }
  for (let head = 0; head < queue.length; head++) {
    tick();
    for (const index of outgoing[queue[head]]) { tick(); if (!--pending[edges[index].target]) queue.push(edges[index].target); }
  }
  return queue;
}

function stronglyConnected(count, edges, incoming, outgoing, tick) {
  const seen = new Uint8Array(count), finish = [];
  for (let root = 0; root < count; root++) {
    if (seen[root]) continue;
    seen[root] = 1; const stack = [{ node: root, next: 0 }];
    while (stack.length) {
      tick(); const frame = stack.at(-1), list = outgoing[frame.node];
      if (frame.next < list.length) {
        const other = edges[list[frame.next++]].target;
        if (!seen[other]) { seen[other] = 1; stack.push({ node: other, next: 0 }); }
      } else { finish.push(frame.node); stack.pop(); }
    }
  }
  seen.fill(0); const result = [];
  for (let i = finish.length - 1; i >= 0; i--) {
    const root = finish[i]; if (seen[root]) continue;
    const members = [], stack = [root]; seen[root] = 1;
    while (stack.length) {
      tick(); const node = stack.pop(); members.push(node);
      for (const index of incoming[node]) { tick(); const other = edges[index].source;
        if (!seen[other]) { seen[other] = 1; stack.push(other); } }
    }
    tick(members.length * Math.ceil(Math.log2(members.length + 1))); members.sort((a, b) => a - b); result.push(members);
  }
  return result;
}

class NodeSets {
  constructor(count, tick) { this.tick = tick; this.parent = Int32Array.from({ length: count }, (_, index) => index);
    this.members = Array.from({ length: count }, (_, index) => [index]); }
  find(node) { let root = node;
    while (this.parent[root] !== root) { this.tick(); root = this.parent[root]; }
    while (node !== root) { this.tick(); const next = this.parent[node]; this.parent[node] = root; node = next; }
    return root;
  }
  merge(first, second) {
    first = this.find(first); second = this.find(second); if (first === second) return first;
    if (this.members[first].length < this.members[second].length ||
      (this.members[first].length === this.members[second].length && first > second)) [first, second] = [second, first];
    for (const node of this.members[second]) { this.tick(); this.members[first].push(node); }
    this.members[second] = null; this.parent[second] = first; return first;
  }
}

class MinHeap {
  constructor(tick) { this.items = []; this.tick = tick; }
  get length() { return this.items.length; }
  less(a, b) { this.tick(); return a.size < b.size || (a.size === b.size && a.root < b.root); }
  push(value) { let index = this.items.length; this.items.push(value);
    while (index > 0) { const parent = (index - 1) >>> 1; if (!this.less(value, this.items[parent])) break;
      this.items[index] = this.items[parent]; index = parent; }
    this.items[index] = value;
  }
  pop() { const first = this.items[0], last = this.items.pop();
    if (this.items.length) { let index = 0;
      while (index * 2 + 1 < this.items.length) { let child = index * 2 + 1;
        if (child + 1 < this.items.length && this.less(this.items[child + 1], this.items[child])) child++;
        if (!this.less(this.items[child], last)) break;
        this.items[index] = this.items[child]; index = child; }
      this.items[index] = last; }
    return first;
  }
}

function treeDegree(meta, node) {
  return meta.sourceTraversal ? meta.flatTree.outCount[node] + meta.flatTree.inCount[node] : meta.adjacency[node].length;
}
function treeAt(meta, node, position) {
  if (!meta.sourceTraversal) return meta.adjacency[node][position];
  const flat = meta.flatTree, outCount = flat.outCount[node];
  return position < outCount ? flat.outEdges[flat.outOffset[node] + position] : flat.inEdges[flat.inOffset[node] + position - outCount];
}
function treePeer(meta, node, position) {
  const flat = meta.flatTree, outCount = flat.outCount[node];
  return position < outCount ? flat.outPeers[flat.outOffset[node] + position] : flat.inPeers[flat.inOffset[node] + position - outCount];
}

// A tree adjacency is a subset of the immutable full graph adjacency. Fixed
// per-node capacities therefore suffice throughout every exchange; counts and
// swap-last deletion retain exactly the previous array push/pop ordering.
function flatTreeStorage(count, incoming, outgoing) {
  const inOffset = new Int32Array(count + 1), outOffset = new Int32Array(count + 1);
  for (let node = 0; node < count; node++) {
    inOffset[node + 1] = inOffset[node] + incoming[node].length;
    outOffset[node + 1] = outOffset[node] + outgoing[node].length;
  }
  return { inOffset, outOffset, inCount: new Int32Array(count), outCount: new Int32Array(count),
    inEdges: new Int32Array(inOffset[count]), outEdges: new Int32Array(outOffset[count]),
    inPeers: new Int32Array(inOffset[count]), outPeers: new Int32Array(outOffset[count]) };
}
function appendFlatTree(flat, edge, index) {
  const outPosition = flat.outOffset[edge.source] + flat.outCount[edge.source]++;
  flat.outEdges[outPosition] = index; flat.outPeers[outPosition] = edge.target;
  const inPosition = flat.inOffset[edge.target] + flat.inCount[edge.target]++;
  flat.inEdges[inPosition] = index; flat.inPeers[inPosition] = edge.source;
}

const nodePosition = (meta, node) => meta.postorder ? meta.tout[node] - 1 : meta.tin[node];

function treeMetadata(count, edges, tree, balance, tick, integer, sourceTraversal = false, postorder = false, incoming, outgoing) {
  tick((sourceTraversal ? 2 : 1) * count + edges.length);
  const adjacency = sourceTraversal ? null : Array.from({ length: count }, () => []);
  // The existing allocation precharge above also precedes capacity prefix
  // construction. No new callbacks or changes to the work budget are added.
  const flatTree = sourceTraversal ? flatTreeStorage(count, incoming, outgoing) : null;
  const lists = { adjacency, flatTree, sourceTraversal };
  for (const index of tree) { tick(); const edge = edges[index];
    if (sourceTraversal) appendFlatTree(flatTree, edge, index);
    else { adjacency[edge.source].push(index); adjacency[edge.target].push(index); }
  }
  const tin = new Int32Array(count).fill(-1), tout = new Int32Array(count), order = [],
    parent = new Int32Array(count).fill(-1), parentEdge = new Int32Array(count).fill(-1), dirty = new Uint8Array(count),
    child = new Int32Array(edges.length).fill(-1), cuts = new Float64Array(edges.length), sums = Float64Array.from(balance);
  for (let root = 0; root < count; root++) {
    if (tin[root] >= 0) continue;
    tin[root] = order.length; if (!postorder) order.push(root);
    const stack = [{ node: root, parent: -1, edge: -1, next: 0 }];
    while (stack.length) {
      tick(); const frame = stack.at(-1);
      if (frame.next < treeDegree(lists, frame.node)) {
        const position = frame.next++, index = treeAt(lists, frame.node, position); if (index === frame.edge) continue;
        const other = sourceTraversal ? treePeer(lists, frame.node, position)
          : edges[index].source === frame.node ? edges[index].target : edges[index].source;
        parent[other] = frame.node; parentEdge[other] = index;
        tin[other] = order.length; if (!postorder) order.push(other); stack.push({ node: other, parent: frame.node, edge: index, next: 0 });
      } else {
        if (postorder) order.push(frame.node);
        tout[frame.node] = order.length;
        if (frame.edge >= 0) {
          child[frame.edge] = frame.node;
          cuts[frame.edge] = edges[frame.edge].target === frame.node ? sums[frame.node] : -sums[frame.node];
          sums[frame.parent] = integer(sums[frame.parent] + sums[frame.node], { operation: "tree cut balance" });
        }
        stack.pop();
      }
    }
  }
  return { tin, tout, order, child, cuts, parent, parentEdge, dirty, postorder, dfsStack: null, ...lists };
}

function updateTreeMetadata(meta, edges, tree, slot, entering, tick, integer, fail, stats) {
  const leaving = tree[slot], amount = meta.cuts[leaving], edge = edges[entering];
  const contains = (ancestor, node) => meta.tin[ancestor] <= nodePosition(meta, node) && nodePosition(meta, node) < meta.tout[ancestor];
  // Objective coefficients are conserved at every vertex. Exchanging one tree
  // edge changes its dual flow only around the entering edge's fundamental
  // cycle, so cuts outside these two ancestor paths are unchanged.
  let current = edge.source;
  while (!contains(current, edge.target)) {
    tick(); const index = meta.parentEdge[current];
    if (index < 0) fail("AIG_NS_INTERNAL", "Entering edge crosses distinct tree components");
    const delta = edges[index].source === current ? amount : -amount;
    meta.cuts[index] = integer(meta.cuts[index] + delta, { operation: "incremental cut" });
    stats.incrementalCutUpdates++; meta.dirty[current] = 1; current = meta.parent[current];
  }
  const lca = current, start = meta.tin[lca], expectedEnd = meta.tout[lca]; meta.dirty[lca] = 1;
  current = edge.target;
  while (current !== lca) {
    tick(); const index = meta.parentEdge[current];
    if (index < 0) fail("AIG_NS_INTERNAL", "Tree ancestor paths disagree");
    const delta = edges[index].source === current ? -amount : amount;
    meta.cuts[index] = integer(meta.cuts[index] + delta, { operation: "incremental cut" });
    stats.incrementalCutUpdates++; meta.dirty[current] = 1; current = meta.parent[current];
  }
  const remove = (node, outgoing) => {
    if (meta.sourceTraversal) {
      const flat = meta.flatTree, offset = (outgoing ? flat.outOffset : flat.inOffset)[node],
        counts = outgoing ? flat.outCount : flat.inCount, indices = outgoing ? flat.outEdges : flat.inEdges,
        peers = outgoing ? flat.outPeers : flat.inPeers;
      for (let i = 0; i < counts[node]; i++) { tick(); const position = offset + i;
        if (indices[position] !== leaving) continue;
        const last = offset + counts[node] - 1;
        indices[position] = indices[last]; peers[position] = peers[last]; counts[node]--; return;
      }
    } else {
      const list = meta.adjacency[node];
      for (let i = 0; i < list.length; i++) { tick(); if (list[i] !== leaving) continue;
        list[i] = list.at(-1); list.pop(); return; }
    }
    fail("AIG_NS_INTERNAL", "Leaving tree edge is absent from endpoint adjacency");
  };
  remove(edges[leaving].source, true); remove(edges[leaving].target, false);
  tick(2);
  if (meta.sourceTraversal) appendFlatTree(meta.flatTree, edge, entering);
  else { meta.adjacency[edge.source].push(entering); meta.adjacency[edge.target].push(entering); }
  edges[leaving].inTree = false; edges[entering].inTree = true; tree[slot] = entering;
  meta.cuts[entering] = -amount; meta.cuts[leaving] = 0; meta.child[leaving] = -1;
  // Reuse a subtree only if its parent, starting DFS index and descendants on
  // the exchanged path are unchanged. This is the same cache validity test as
  // Graphviz's range invalidation, expressed with half-open ranges. Source
  // traversal uses dfs_range's postorder numbering; canonical traversal keeps
  // its original preorder numbering. The subtree contains the node in both.
  // Reuse bounded per-solve storage. The old object frame stack allocated one
  // short-lived object for every visited node on every pivot. Only storage
  // changes here: traversal, visit timing and every charged operation retain
  // their existing order, including interrupted metadata updates.
  const stack = meta.dfsStack ??= { nodes: new Int32Array(meta.parent.length),
    parentEdges: new Int32Array(meta.parent.length), next: new Int32Array(meta.parent.length) };
  let cursor = start, depth = 0;
  const visit = (node, parent, parentEdge) => {
    tick(); stats.incrementalDfsNodes++;
    meta.parent[node] = parent; meta.parentEdge[node] = parentEdge;
    meta.tin[node] = cursor; if (!meta.postorder) meta.order[cursor++] = node;
    stack.nodes[depth] = node; stack.parentEdges[depth] = parentEdge; stack.next[depth] = 0; depth++;
  };
  visit(lca, meta.parent[lca], meta.parentEdge[lca]);
  if (meta.sourceTraversal) {
    const { outOffset, inOffset, outCount, inCount, outEdges, inEdges, outPeers, inPeers } = meta.flatTree;
    while (depth) {
      tick(); const position = depth - 1, node = stack.nodes[position], parentEdge = stack.parentEdges[position];
      const next = stack.next[position], outgoing = outCount[node];
      if (next < outgoing + inCount[node]) {
        stack.next[position]++;
        const out = next < outgoing, offset = out ? outOffset[node] + next : inOffset[node] + next - outgoing;
        const index = out ? outEdges[offset] : inEdges[offset]; if (index === parentEdge) continue;
        const other = out ? outPeers[offset] : inPeers[offset];
        if (meta.parentEdge[other] === index && meta.tin[other] === cursor && !meta.dirty[other]) {
          cursor = meta.tout[other]; stats.reusedDfsSubtrees++;
        } else visit(other, node, index);
      } else {
        if (meta.postorder) meta.order[cursor++] = node;
        meta.tout[node] = cursor; meta.dirty[node] = 0;
        if (parentEdge >= 0) meta.child[parentEdge] = node;
        depth--;
      }
    }
  } else {
    while (depth) {
      tick(); const position = depth - 1, node = stack.nodes[position], parentEdge = stack.parentEdges[position];
      if (stack.next[position] < meta.adjacency[node].length) {
        const index = meta.adjacency[node][stack.next[position]++]; if (index === parentEdge) continue;
        const item = edges[index], other = item.source === node ? item.target : item.source;
        if (meta.parentEdge[other] === index && meta.tin[other] === cursor && !meta.dirty[other]) {
          cursor = meta.tout[other]; stats.reusedDfsSubtrees++;
        } else visit(other, node, index);
      } else {
        if (meta.postorder) meta.order[cursor++] = node;
        meta.tout[node] = cursor; meta.dirty[node] = 0;
        if (parentEdge >= 0) meta.child[parentEdge] = node;
        depth--;
      }
    }
  }
  if (cursor !== expectedEnd) fail("AIG_NS_INTERNAL", "Tree exchange changed the ancestor subtree size", { expectedEnd, cursor });
}
