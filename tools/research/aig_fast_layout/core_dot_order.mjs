// Independent bounded study of Graphviz 16.1.0 lib/dotgen/mincross.c:
// build_ranks, medians, mincross_step, transpose and mincross. No upstream code
// is copied. Scope: a proper DAG without clusters, flat edges or physical ports.
// Each unmerged original-edge segment has unit xpenalty. Parallel segments
// remain repeated neighbors, preserving their multiplicity in crossing costs.
// This does not reproduce dot's virtual-edge merging, rank or coordinate solver.

/** Span-weighted median used by dot; values must be sorted neighbor orders. */
export function dotMedian(values) {
  const count = values.length;
  if (!count) return -1;
  const middle = Math.floor(count / 2);
  if (count % 2) return values[middle];
  const low = values[middle - 1], high = values[middle];
  const leftSpan = low - values[0], rightSpan = values[count - 1] - high;
  return leftSpan === rightSpan ? (low + high) / 2
    : (low * rightSpan + high * leftSpan) / (leftSpan + rightSpan);
}

/** Both order costs, excluding common-neighbor ties, in O(first + second). */
export function adjacentPairCosts(first, second, tick) {
  let before = 0, after = 0, right = 0;
  for (let left = 0; left < first.length;) {
    tick();
    const value = first[left];
    let end = left + 1;
    while (end < first.length && first[end] === value) { tick(); end++; }
    while (right < second.length && second[right] < value) { tick(); right++; }
    const less = right;
    while (right < second.length && second[right] === value) { tick(); right++; }
    before += (end - left) * less;
    after += (end - left) * (second.length - right);
    left = end;
  }
  return { before, after };
}

export function orderDotLayers(graph, options, totalTick, crossingScore) {
  const { nodes, layers } = graph;
  const searchLimit = Symbol("ordering search quota");
  let searching = false, orderingWork = 0, orderingSearchWork = 0;
  const tick = (amount = 1) => {
    // Overall resource failure always propagates. Only our private search
    // sentinel can be recovered, after a feasible scored snapshot exists.
    totalTick(amount); orderingWork += amount;
    if (searching) {
      orderingSearchWork += amount;
      if (orderingSearchWork > options.maxOrderingWork) throw searchLimit;
    }
  };
  const positions = new Int32Array(nodes.length), versions = new Float64Array(layers.length);
  const incomingCache = new Array(nodes.length), outgoingCache = new Array(nodes.length);
  const stats = { orderingPolicy: "dot", orderingSweeps: 0, orderingStarts: 0,
    transposeCalls: 0, transposePassesRun: 0, transposeComparisons: 0,
    transposeStrictSwaps: 0, transposeTieSwaps: 0, transposePassLimitHits: 0,
    transposeCrossingReduction: 0, orderingPasses: [], searchTruncated: false, searchTruncatedReason: null,
    orderingReference: "Graphviz 16.1.0 mincross; bounded independent port-free DAG subset",
    crossingWeightPolicy: "Unit per unmerged proper segment; parallel multiplicity retained",
    crossingMetric: "Adjacent-layer inversion proxy; not final spline intersections" };
  const update = rank => {
    versions[rank]++;
    layers[rank].forEach((index, position) => { tick(); positions[index] = position; });
  };
  const save = () => layers.map(layer => { tick(layer.length); return [...layer]; });
  const restore = snapshot => {
    for (let rank = 0; rank < layers.length; rank++) { layers[rank] = [...snapshot[rank]]; update(rank); }
  };
  for (let rank = 0; rank < layers.length; rank++) update(rank);
  const score = () => crossingScore(graph, positions, tick);
  let bestScore = score(), best = save();
  stats.initialProperCrossings = bestScore.crossings;
  const consider = () => {
    const current = score();
    // Like dot, retain equally good candidates so reverse-tie exploration can
    // influence the next pass; never sacrifice the best crossing count.
    if (current.crossings <= bestScore.crossings) {
      // Publishing score and snapshot must be atomic: quota exhaustion midway
      // through copying may not attach a new score to an older node ordering.
      const snapshot = save(); bestScore = current; best = snapshot;
    }
    return current;
  };
  const neighborOrders = (index, outgoing) => {
    const node = nodes[index], peers = outgoing ? node.outgoing : node.incoming;
    const neighborRank = node.rank + (outgoing ? 1 : -1);
    const version = versions[neighborRank] ?? 0, cache = outgoing ? outgoingCache : incomingCache;
    if (cache[index]?.version === version) return cache[index].values;
    const values = peers.map(peer => { tick(); return positions[peer]; });
    values.sort((a, b) => { tick(); return a - b; });
    cache[index] = { version, values };
    return values;
  };
  const transpose = reverse => {
    if (!options.transposePasses) return;
    stats.transposeCalls++;
    const candidates = new Uint8Array(layers.length).fill(1);
    for (let pass = 0; pass < options.transposePasses; pass++) {
      stats.transposePassesRun++;
      let reduction = 0;
      for (let rank = 0; rank < layers.length; rank++) {
        tick();
        if (!candidates[rank]) continue;
        candidates[rank] = 0;
        const layer = layers[rank];
        for (let position = 0; position + 1 < layer.length; position++) {
          tick(); stats.transposeComparisons++;
          const left = layer[position], right = layer[position + 1];
          const incoming = adjacentPairCosts(neighborOrders(left, false), neighborOrders(right, false), tick);
          const outgoing = adjacentPairCosts(neighborOrders(left, true), neighborOrders(right, true), tick);
          const before = incoming.before + outgoing.before, after = incoming.after + outgoing.after;
          if (after > before || (after === before && (!reverse || before === 0))) continue;
          layer[position] = right; layer[position + 1] = left;
          positions[right] = position; positions[left] = position + 1;
          versions[rank]++;
          candidates[rank] = 1;
          if (rank) candidates[rank - 1] = 1;
          if (rank + 1 < layers.length) candidates[rank + 1] = 1;
          if (after < before) stats.transposeStrictSwaps++; else stats.transposeTieSwaps++;
          reduction += before - after;
        }
      }
      stats.transposeCrossingReduction += reduction;
      if (!reduction) break;
      if (pass + 1 === options.transposePasses) stats.transposePassLimitHits++;
    }
  };
  const initialize = backwards => {
    const visited = new Uint8Array(nodes.length), next = layers.map(() => []);
    // Node indices and neighbor lists originate in stable ID-sorted input. Each
    // root's breadth-first component is exhausted before the next root, as in
    // build_ranks; rank-local installation retains the discovered order.
    for (const node of nodes) {
      tick();
      if (visited[node.index] || (backwards ? node.outgoing : node.incoming).length) continue;
      const queue = [node.index]; visited[node.index] = 1;
      for (let head = 0; head < queue.length; head++) {
        tick();
        const index = queue[head], current = nodes[index];
        next[current.rank].push(index);
        for (const peer of backwards ? current.incoming : current.outgoing) {
          tick();
          if (!visited[peer]) { visited[peer] = 1; queue.push(peer); }
        }
      }
    }
    restore(next); stats.orderingStarts++;
    if (score().crossings) transpose(false);
  };
  const sweep = iteration => {
    const down = iteration % 2 === 0, reverse = iteration % 4 < 2;
    for (let step = 1; step < layers.length; step++) {
      const rank = down ? step : layers.length - 1 - step;
      const layer = layers[rank], active = [], slots = [];
      for (let position = 0; position < layer.length; position++) {
        tick();
        const index = layer[position], median = dotMedian(neighborOrders(index, !down));
        if (median >= 0) { active.push({ index, median, prior: position }); slots.push(position); }
      }
      // dot's constrained bubble reorder is unnecessary in this port/cluster-
      // free subset. Use a bounded sort, keep no-neighbor slots fixed, and
      // alternate deterministic ties. This is not byte-for-byte dot ordering.
      active.sort((a, b) => { tick(); return a.median - b.median || (reverse ? b.prior - a.prior : a.prior - b.prior); });
      active.forEach((item, index) => { tick(); layer[slots[index]] = item.index; });
      update(rank);
    }
    stats.orderingSweeps++;
    transpose(!reverse);
  };
  const search = () => {
    for (let pass = 0; pass < 3; pass++) {
      if (pass < 2) initialize(pass === 1); else restore(best);
      let current = consider(), stale = 0, completed = 0;
      const before = current.crossings;
      const limit = pass < 2 ? Math.min(4, options.sweeps) : options.sweeps;
      for (let iteration = 0; iteration < limit && stale < 8 && current.crossings; iteration++) {
        const previousBest = bestScore.crossings;
        stale++; sweep(iteration); completed++;
        current = consider();
        if (current.crossings < 0.995 * previousBest) stale = 0;
      }
      stats.orderingPasses.push({ pass, before, after: current.crossings, best: bestScore.crossings, sweeps: completed });
      if (!bestScore.crossings) break;
    }
    restore(best);
    stats.beforeFinalTransposeCrossings = bestScore.crossings;
    if (bestScore.crossings) { transpose(false); consider(); }
  };
  if (options.sweeps && bestScore.crossings) {
    searching = true;
    try { search(); }
    catch (error) {
      if (error !== searchLimit) throw error;
      stats.searchTruncated = true;
      stats.searchTruncatedReason = "maxOrderingWork";
    } finally { searching = false; }
  }
  stats.beforeFinalTransposeCrossings ??= bestScore.crossings;
  // Restoring a complete saved ordering bypasses only the search quota; every
  // cleanup operation still charges the unchanged overall layout budget.
  restore(best);
  return { ...stats, properCrossings: bestScore.crossings, orderingDistance: bestScore.distance,
    orderingWork, orderingSearchWork, orderingSearchWorkLimit: options.maxOrderingWork };
}

/**
 * Port/flat/cluster-free behavior of Graphviz 16.1.0 mincross.c:1403.
 * Equal medians are exchanged locally on every reverse pass, not globally
 * reversed. No-median nodes retain their slots; the non-reverse scan endpoint
 * still shrinks on each pass because this subset has no fixed flat constraints.
 * The caller owns the work limit and publishes only complete scored snapshots.
 */
export function reorderDotSourceLiteral(layer, medianOf, reverse, tick, exchanged = () => {}) {
  let end = layer.length;
  for (let pass = 0; pass < layer.length; pass++) {
    tick();
    let left = 0;
    while (left < end) {
      tick();
      while (left < end && medianOf(layer[left]) < 0) { tick(); left++; }
      if (left === end) break;
      let right = left + 1;
      while (right < end && medianOf(layer[right]) < 0) { tick(); right++; }
      if (right === end) break;
      const first = medianOf(layer[left]), second = medianOf(layer[right]);
      if (first > second || (reverse && first === second)) {
        [layer[left], layer[right]] = [layer[right], layer[left]];
        exchanged(left, right);
      }
      left = right;
    }
    if (!reverse) end--;
  }
}

/** Same final local-exchange permutation as reorderDotSourceLiteral. Forward
 * bubble passes are a stable sort of movable nodes. Reverse passes can be
 * expressed as equal-median prefix rotations, computed by ordered counts
 * instead of repeated pair swaps. Fixed negative
 * median slots remain in place, but still count toward the source pass count.
 * This is a permutation-equivalent optimization, not a different tie policy. */
export function reorderDotSource(layer, medianOf, reverse, tick, exchanged = () => {}) {
  const slots = [], items = [];
  for (let slot = 0; slot < layer.length; slot++) {
    tick(); const value = medianOf(layer[slot]);
    if (value < 0) continue;
    slots.push(slot); items.push({ node: layer[slot], value, originalOrder: items.length });
  }
  items.sort((a, b) => { tick(); return a.value - b.value; });
  if (reverse && items.length > 1) reverseSourceGroups(items, layer.length, tick);
  // Publish by swaps so the existing caller can keep its position table in
  // sync. A quota interruption still belongs to its complete-best restore.
  const positions = new Map();
  for (const slot of slots) { tick(); positions.set(layer[slot], slot); }
  for (let index = 0; index < slots.length; index++) {
    tick(); const first = slots[index], second = positions.get(items[index].node);
    if (first === second) continue;
    [layer[first], layer[second]] = [layer[second], layer[first]];
    positions.set(layer[first], first); positions.set(layer[second], second); exchanged(first, second);
  }
}

function reverseSourceGroups(items, passes, tick) {
  const greater = new Int32Array(items.length + 1);
  const prefix = position => { let sum = 0;
    for (let index = position + 1; index > 0; index -= index & -index) { tick(); sum += greater[index]; }
    return sum;
  };
  // A bubble pass removes the first element greater than v from the remaining
  // prefix. Until all H greater elements have passed, the equal-v sequence is
  // rotated once only in the prefix preceding that next greater element.
  // Hence prefix length c rotates by the number of greater elements between
  // the c-th and (c+1)-th original v; the entire group then rotates passes-H
  // additional times. Greater counts are obtained in descending-value order.
  for (let end = items.length; end > 0;) {
    tick(); let start = end - 1;
    while (start > 0 && items[start - 1].value === items[end - 1].value) { tick(); start--; }
    const size = end - start;
    if (size > 1) {
      tick(size); const group = items.slice(start, end), shifts = new Int32Array(size);
      let previous = prefix(group[0].originalOrder);
      for (let index = 1; index < size; index++) {
        tick(); const next = prefix(group[index].originalOrder);
        shifts[index - 1] = (next - previous) % index; previous = next;
      }
      shifts[size - 1] = (passes - previous) % size;
      // Reverse "append item c, rotate prefix c". The last appended item is
      // at c-1-shift[c] in the current circular order. Delete that slot and
      // undo the rotation on the remaining slots. Fenwick select avoids either
      // shifting an array or walking a long circular list for every deletion.
      const available = new Int32Array(size + 1);
      for (let index = 1; index <= size; index++) { tick(); available[index] = index & -index; }
      let highest = 1; while (highest * 2 <= size) highest *= 2;
      let offset = 0;
      for (let count = size; count > 0; count--) {
        tick(); const shift = shifts[count - 1], rank = (offset + count - 1 - shift) % count;
        let index = 0, residual = rank;
        for (let step = highest; step; step >>= 1) {
          tick(); const next = index + step;
          if (next <= size && available[next] <= residual) { residual -= available[next]; index = next; }
        }
        items[start + index] = group[count - 1];
        for (let cursor = index + 1; cursor <= size; cursor += cursor & -cursor) { tick(); available[cursor]--; }
        if (count > 1) {
          const remaining = count - 1;
          offset = ((offset - Number(rank < offset) - shift) % remaining + remaining) % remaining;
        }
      }
    }
    for (let item = start; item < end; item++) {
      tick();
      for (let index = items[item].originalOrder + 1; index < greater.length; index += index & -index) { tick(); greater[index]++; }
    }
    end = start;
  }
}

/**
 * Opt-in source-behavior experiment; orderDotLayers above remains unchanged.
 * References (fixed commit e41c710710be080ad37af1b51c6e2f8beffa9ee5):
 * Graphviz lib/dotgen/{class2.c:174,decomp.c:85,mincross.c:333,677,693,
 * 1200,1403,1454,1750}. Independent implementation of the specified traversal,
 * local-exchange and stopping rules. Upstream license: EPL-2.0.
 * Scope remains unmerged proper DAGs without clusters, flat edges or ports.
 * Canonical original-node/edge sequence follows the owning AIG view's DOT
 * projection; no native snapshot, coordinates or oracle ordering is consulted.
 */
export function orderDotSourceLayers(graph, options, totalTick, crossingScore) {
  const { nodes } = graph, quota = Symbol("dot-source ordering search quota");
  let searching = false, orderingWork = 0, orderingSearchWork = 0;
  const tick = (amount = 1) => {
    totalTick(amount); orderingWork += amount;
    if (searching) {
      orderingSearchWork += amount;
      if (orderingSearchWork > options.maxOrderingWork) throw quota;
    }
  };
  const positions = new Int32Array(nodes.length), versions = new Float64Array(graph.layers.length);
  // Keep Number-valued ranks/versions exact without adding an Int32 range cap.
  const nodeRanks = new Float64Array(nodes.length);
  const incomingCache = new Array(nodes.length), outgoingCache = new Array(nodes.length);
  const incomingVersions = new Float64Array(nodes.length).fill(-1), outgoingVersions = new Float64Array(nodes.length).fill(-1);
  const stats = { orderingPolicy: "dot-source", orderingSweeps: 0, orderingStarts: 0,
    transposeCalls: 0, transposePassesRun: 0, transposeComparisons: 0,
    transposeStrictSwaps: 0, transposeTieSwaps: 0, transposePassLimitHits: 0,
    transposeCrossingReduction: 0, orderingPasses: [], orderingPassesOmitted: 0,
    sourceComponents: 0, sourceComponentsInitialized: 0, sourceComponentsCompleted: 0,
    sourceReorderComparisons: 0, sourceReorderSwaps: 0,
    sourceReorderPolicy: options.dotSourceReorderPolicy ?? "batched",
    sourceMaxIterations: options.sweeps, sourceMinQuit: options.dotSourceMinQuit,
    sourceMclimit: options.dotSourceMclimit,
    sourceTransposePolicy: "Repeat until strict crossing reduction stops; bounded by ordering search and overall work, not transposePasses",
    sourceInitialBestPolicy: "Infinity per component; canonical ordering is only the interruption fallback",
    sourceScope: "Canonical view projection, class2 insertion order and decompose DFS; unmerged DAG subset without clusters, flats or ports",
    searchTruncated: false, searchTruncatedReason: null,
    orderingReference: "Graphviz 16.1.0 source traversal, local reorder, three-pass and transpose stopping semantics",
    crossingWeightPolicy: "Unit per unmerged proper segment; parallel multiplicity retained",
    crossingMetric: "Adjacent-layer inversion proxy; not final spline intersections" };
  const update = (rows, captureRanks = false) => {
    for (const row of rows) {
      tick();
      if (row.length) versions[nodes[row[0]].rank]++;
      for (let i = 0; i < row.length; i++) {
        tick(); const index = row[i];
        if (captureRanks) nodeRanks[index] = nodes[index].rank;
        positions[index] = i;
      }
    }
  };
  const save = rows => rows.map(row => { tick(row.length + 1); return [...row]; });
  update(graph.layers, true);
  const initial = crossingScore(graph, positions, tick), fallback = save(graph.layers);
  stats.initialProperCrossings = initial.crossings;
  let incoming, outgoing, states = null, componentTraversal = null;
  const neighborOrders = (index, forward) => {
    const neighborRank = nodeRanks[index] + (forward ? 1 : -1);
    const version = versions[neighborRank] ?? 0, cache = forward ? outgoingCache : incomingCache;
    const cacheVersions = forward ? outgoingVersions : incomingVersions;
    if (cacheVersions[index] === version) return cache[index];
    const peers = forward ? outgoing[index] : incoming[index], values = cache[index] || [];
    // Proper dummy nodes have one neighbor per direction. Row-version changes
    // must still charge that read, but need not allocate a map result and cache
    // record on every invalidation. Neighbor topology is fixed during search.
    if (peers.length === 1) { tick(); values[0] = positions[peers[0]]; }
    else if (peers.length > 1) {
      for (let i = 0; i < peers.length; i++) { tick(); values[i] = positions[peers[i]]; }
      // Keep the same native stable sort, input sequence and comparator ticks.
      values.sort((a, b) => { tick(); return a - b; });
    }
    // A quota/outer failure during fill or sort never publishes this version.
    // Search then exits; complete-best restoration does not read these caches.
    cache[index] = values;
    cacheVersions[index] = version;
    return values;
  };
  const transpose = (state, reverse) => {
    stats.transposeCalls++;
    const active = new Uint8Array(state.rows.length).fill(1);
    while (true) {
      tick(); stats.transposePassesRun++;
      let reduction = 0;
      for (let rank = 0; rank < state.rows.length; rank++) {
        tick(); if (!active[rank]) continue; active[rank] = 0;
        const row = state.rows[rank];
        for (let i = 0; i + 1 < row.length; i++) {
          tick(); stats.transposeComparisons++;
          const left = row[i], right = row[i + 1];
          const beforeIn = adjacentPairCosts(neighborOrders(left, false), neighborOrders(right, false), tick);
          const beforeOut = adjacentPairCosts(neighborOrders(left, true), neighborOrders(right, true), tick);
          const before = beforeIn.before + beforeOut.before, after = beforeIn.after + beforeOut.after;
          if (!(after < before || (reverse && before > 0 && after === before))) continue;
          row[i] = right; row[i + 1] = left; positions[right] = i; positions[left] = i + 1;
          versions[nodes[left].rank]++; active[rank] = 1;
          if (rank) active[rank - 1] = 1;
          if (rank + 1 < active.length) active[rank + 1] = 1;
          reduction += before - after;
          if (after < before) stats.transposeStrictSwaps++; else stats.transposeTieSwaps++;
        }
      }
      stats.transposeCrossingReduction += reduction;
      if (reduction < 1) break;
    }
  };
  const score = state => crossingScore({ nodes, layers: state.rows }, positions, tick);
  const consider = state => {
    const current = score(state);
    if (current.crossings <= state.bestScore) {
      const copied = save(state.rows); // Commit score and rows only after copy completes.
      state.best = copied; state.bestScore = current.crossings;
    }
    return current.crossings;
  };
  const restore = state => { state.rows = save(state.best); update(state.rows); };
  const initialize = (state, backwards) => {
    const rows = state.rows.map(() => []), seen = new Set();
    for (const index of state.discovery) {
      tick();
      if (seen.has(index) || (backwards ? outgoing[index] : incoming[index]).length) continue;
      const queue = [index]; seen.add(index);
      for (let head = 0; head < queue.length; head++) {
        tick(); const current = queue[head]; rows[nodes[current].rank - state.minRank].push(current);
        for (const peer of backwards ? incoming[current] : outgoing[current]) {
          tick(); if (!seen.has(peer)) { seen.add(peer); queue.push(peer); }
        }
      }
    }
    state.rows = rows; update(rows); stats.orderingStarts++;
    if (score(state).crossings > 0) transpose(state, false);
  };
  const sweep = (state, iteration) => {
    const down = iteration % 2 === 0, reverse = iteration % 4 < 2;
    for (let step = 1; step < state.rows.length; step++) {
      const rank = down ? step : state.rows.length - 1 - step, row = state.rows[rank];
      const medians = new Map();
      for (const index of row) { tick(); medians.set(index, dotMedian(neighborOrders(index, !down))); }
      // Port-free VAL uses 256 * order. Dividing every median by that exact
      // power of two preserves source comparisons, including fractional ties.
      const reorder = options.dotSourceReorderPolicy === "literal" ? reorderDotSourceLiteral : reorderDotSource;
      reorder(row, index => { stats.sourceReorderComparisons++; return medians.get(index); }, reverse, tick,
        (first, second) => {
          stats.sourceReorderSwaps++; positions[row[first]] = first; positions[row[second]] = second;
        });
      if (row.length) versions[nodes[row[0]].rank]++;
    }
    stats.orderingSweeps++; transpose(state, !reverse);
  };
  searching = true;
  try {
    const built = sourceComponents(graph, options.viewStyle, tick);
    incoming = built.incoming; outgoing = built.outgoing;
    // Publish the complete component partition atomically. Partial discovery
    // cannot replace the original complete fallback after quota exhaustion.
    states = built.states; stats.sourceComponents = states.length; componentTraversal = built;
    for (let component = 0; component < states.length; component++) {
      const state = states[component]; let current = Infinity;
      stats.sourceComponentsInitialized++;
      for (let pass = 0; pass < 3; pass++) {
        if (pass < 2) { initialize(state, pass === 1); current = consider(state); }
        else { if (current > state.bestScore) restore(state); current = state.bestScore; }
        const before = current, limit = pass < 2 ? Math.min(4, options.sweeps) : options.sweeps;
        let stale = 0, completed = 0;
        for (let iteration = 0; iteration < limit; iteration++) {
          tick();
          if (stale++ >= options.dotSourceMinQuit || current === 0) break;
          const previousBest = state.bestScore;
          sweep(state, iteration); completed++; current = consider(state);
          if (current < 0.995 * previousBest) stale = 0;
        }
        const record = { component, pass, before, after: current, best: state.bestScore, sweeps: completed };
        if (stats.orderingPasses.length < 36) stats.orderingPasses.push(record); else stats.orderingPassesOmitted++;
        if (current === 0) break;
      }
      if (current > state.bestScore) restore(state);
      if (state.bestScore > 0) { transpose(state, false); consider(state); }
      stats.sourceComponentsCompleted++;
    }
  } catch (error) {
    if (error !== quota) throw error;
    stats.searchTruncated = true; stats.searchTruncatedReason = "maxOrderingWork";
  } finally { searching = false; }
  if (options.dotCoordinateTraversal === "source") {
    // Source coordinates need their semantic insertion sequence even if the
    // optional ordering search stopped during component discovery. This is
    // required initialization, charged to the unchanged overall hard limit.
    componentTraversal ||= sourceComponents(graph, options.viewStyle, tick);
    tick(nodes.length + graph.logicalEdges.length);
    graph.dotSourceTraversal = { nodes: componentTraversal.states.flatMap(state => state.discovery),
      logicalEdges: componentTraversal.logicalEdges };
  }
  // The original source best starts at infinity. This fallback is separate:
  // it supplies only components whose first complete scored state was not
  // published before interruption. A finished source result may legitimately
  // differ from the canonical initial ordering even at equal crossing count.
  let merged = fallback;
  if (states) {
    merged = graph.layers.map(() => []); tick(merged.length);
    for (const state of states) {
      const rows = state.best || state.fallback;
      for (let rank = 0; rank < rows.length; rank++) {
        tick(); for (const index of rows[rank]) { tick(); merged[state.minRank + rank].push(index); }
      }
    }
  }
  for (let rank = 0; rank < graph.layers.length; rank++) { tick(); graph.layers[rank] = merged[rank]; }
  update(graph.layers);
  const finalScore = crossingScore(graph, positions, tick);
  return { ...stats, properCrossings: finalScore.crossings, orderingDistance: finalScore.distance,
    orderingWork, orderingSearchWork, orderingSearchWorkLimit: options.maxOrderingWork };
}

function sourceComponents(graph, viewStyle, tick) {
  const { nodes, logicalEdges } = graph;
  const lex = (a, b) => a < b ? -1 : a > b ? 1 : 0;
  const collator = viewStyle === "standard" ? new Intl.Collator("en", { numeric: true }) : null;
  const compareId = (a, b) => (collator?.compare(a, b) || 0) || lex(a, b);
  const real = nodes.filter(node => !node.dummy);
  tick(nodes.length + real.length * Math.ceil(Math.log2(real.length + 1)));
  real.sort((a, b) => compareId(a.id, b.id));
  const originalOrder = new Int32Array(nodes.length);
  real.forEach((node, index) => { tick(); originalOrder[node.index] = index; });
  const sequence = [...logicalEdges];
  tick(sequence.length * Math.ceil(Math.log2(sequence.length + 1)));
  sequence.sort((a, b) => originalOrder[a.source] - originalOrder[b.source] || originalOrder[a.target] - originalOrder[b.target]
    || compareId(a.original.id, b.original.id));
  tick(nodes.length * 2);
  const incoming = nodes.map(() => []), outgoing = nodes.map(() => []);
  for (const edge of sequence) for (let i = 1; i < edge.chain.length; i++) {
    tick(); const tail = edge.chain[i - 1], head = edge.chain[i]; outgoing[tail].push(head); incoming[head].push(tail);
  }
  const processed = new Uint8Array(nodes.length), owner = new Int32Array(nodes.length).fill(-1), states = [];
  for (const root of real) {
    tick(); if (processed[root.index]) continue;
    const discovery = [], stack = [root.index]; let minRank = Infinity, maxRank = -Infinity;
    while (stack.length) {
      tick(); const index = stack.pop(); if (processed[index]) continue;
      processed[index] = 1; owner[index] = states.length; discovery.push(index);
      minRank = Math.min(minRank, nodes[index].rank); maxRank = Math.max(maxRank, nodes[index].rank);
      // decompose marks on pop. A pending node may be pushed again; replacing
      // this with mark-on-push DFS changes the source's discovered node order.
      for (const peers of [incoming[index], outgoing[index]]) for (let i = peers.length - 1; i >= 0; i--) {
        tick(); if (!processed[peers[i]]) stack.push(peers[i]);
      }
    }
    tick(maxRank - minRank + 1);
    const rows = Array.from({ length: maxRank - minRank + 1 }, () => []);
    states.push({ discovery, minRank, rows, fallback: rows, best: null, bestScore: Infinity });
  }
  // One global scan retains each component's original rank-local fallback
  // without scanning wide ranks once per disconnected component.
  for (const row of graph.layers) for (const index of row) {
    tick(); const state = states[owner[index]];
    if (!state) { const error = new Error("Proper node is absent from the source component partition");
      error.code = "AIG_DOT_SOURCE_COMPONENT"; throw error; }
    state.rows[nodes[index].rank - state.minRank].push(index);
  }
  return { incoming, outgoing, states, logicalEdges: sequence.map(edge => edge.original.id) };
}
