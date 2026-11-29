import { orderDotLayers, orderDotSourceLayers } from "./core_dot_order.mjs";

export function orderLayers(graph, options, tick) {
  if (options.orderingPolicy === "dot-source") return orderDotSourceLayers(graph, options, tick, crossingScore);
  if (options.orderingPolicy === "dot") return orderDotLayers(graph, options, tick, crossingScore);
  return orderPrototypeLayers(graph, options, tick);
}

// Retain the original alternating mean/simple-median experiment for ablation.
// Its earlier ELK heuristic reference does not establish AIG suitability.
function orderPrototypeLayers(graph, options, tick) {
  const { nodes, layers } = graph;
  const positions = new Int32Array(nodes.length);
  const update = layer => layer.forEach((index, order) => { positions[index] = order; tick(); });
  layers.forEach(update);
  const score = () => crossingScore(graph, positions, tick);
  let bestScore = score(), best = layers.map(layer => [...layer]);
  const initialCrossings = bestScore.crossings;
  for (let sweep = 0; sweep < options.sweeps; sweep++) {
    const forward = sweep % 2 === 0;
    for (let step = 0; step < layers.length; step++) {
      const rank = forward ? step : layers.length - 1 - step;
      const layer = layers[rank];
      const keys = new Map();
      for (const index of layer) {
        tick();
        const peers = forward ? nodes[index].incoming : nodes[index].outgoing;
        const values = peers.map(peer => { tick(); return positions[peer]; });
        values.sort((a, b) => { tick(); return a - b; });
        const median = values.length ? (values[Math.floor((values.length - 1) / 2)] + values[Math.floor(values.length / 2)]) / 2 : positions[index];
        const average = values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : positions[index];
        keys.set(index, { primary: sweep % 4 < 2 ? average : median, secondary: sweep % 4 < 2 ? median : average, prior: positions[index] });
      }
      layer.sort((a, b) => { tick(); const first = keys.get(a), second = keys.get(b);
        return first.primary - second.primary || first.secondary - second.secondary || first.prior - second.prior || a - b; });
      update(layer);
    }
    const current = score();
    if (current.crossings < bestScore.crossings || (current.crossings === bestScore.crossings && current.distance < bestScore.distance)) {
      bestScore = current; best = layers.map(layer => [...layer]);
    }
  }
  for (let rank = 0; rank < layers.length; rank++) layers[rank] = best[rank];
  layers.forEach(update);
  return { initialProperCrossings: initialCrossings, properCrossings: bestScore.crossings, orderingSweeps: options.sweeps, orderingPolicy: "prototype",
    orderingDistance: bestScore.distance, crossingMetric: "Adjacent-layer inversion proxy; not final spline intersections" };
}

function crossingScore(graph, positions, tick) {
  let crossings = 0, distance = 0;
  for (let rank = 0; rank < graph.layers.length - 1; rank++) {
    const left = graph.layers[rank], right = graph.layers[rank + 1];
    const tree = new Float64Array(right.length + 1);
    let inserted = 0;
    const sum = position => { let total = 0; for (let index = position + 1; index > 0; index -= index & -index) { tick(); total += tree[index]; } return total; };
    const add = position => { for (let index = position + 1; index < tree.length; index += index & -index) { tick(); tree[index]++; } };
    for (const index of left) {
      const targets = graph.nodes[index].outgoing;
      // Query before insertion excludes pairs with a common source. Prefix
      // inclusivity similarly excludes pairs ending at one target.
      for (const target of targets) {
        tick(); crossings += inserted - sum(positions[target]);
        distance += Math.abs((positions[index] + 0.5) / left.length - (positions[target] + 0.5) / right.length);
      }
      for (const target of targets) { add(positions[target]); inserted++; }
    }
  }
  return { crossings, distance };
}

export function positionNodes(graph, options, tick) {
  const { nodes, layers } = graph;
  const separation = (first, second) => (first.width + second.width) / 2 +
    (first.dummy || second.dummy ? options.dummySpacing : options.nodeSpacing);
  for (const layer of layers) {
    let x = 0;
    for (let i = 0; i < layer.length; i++) {
      tick();
      if (i) x += separation(nodes[layer[i - 1]], nodes[layer[i]]);
      nodes[layer[i]].x = x;
    }
    for (const index of layer) nodes[index].x -= x / 2;
  }
  for (let sweep = 0; sweep < options.coordinateSweeps; sweep++) {
    const forward = sweep % 2 === 0;
    for (let step = 0; step < layers.length; step++) {
      const rank = forward ? step : layers.length - 1 - step, layer = layers[rank];
      let prefix = 0;
      const offsets = [], blocks = [];
      for (let i = 0; i < layer.length; i++) {
        tick();
        const node = nodes[layer[i]], neighbors = forward ? node.incoming : node.outgoing;
        if (i) prefix += separation(nodes[layer[i - 1]], node);
        offsets.push(prefix);
        let desired = node.x;
        if (neighbors.length) {
          let sum = 0;
          for (const peer of neighbors) { tick(); sum += nodes[peer].x; }
          desired = sum / neighbors.length;
        }
        // Weighted isotonic projection provides minimum separations in O(layer
        // size), without a pairwise collision-repair loop. This is a prototype
        // compaction policy, not a claim to implement full Brandes–Köpf.
        const weight = node.dummy ? 2 : 1;
        blocks.push({ start: i, end: i, weight, sum: (desired - prefix) * weight });
        while (blocks.length > 1) {
          tick();
          const last = blocks.at(-1), previous = blocks.at(-2);
          if (previous.sum / previous.weight <= last.sum / last.weight) break;
          blocks.pop(); previous.end = last.end; previous.sum += last.sum; previous.weight += last.weight;
        }
      }
      for (const block of blocks) for (let i = block.start; i <= block.end; i++) {
        tick(); nodes[layer[i]].x = block.sum / block.weight + offsets[i];
      }
    }
  }
  const rowHeights = layers.map(layer => layer.reduce((height, index) => Math.max(height, nodes[index].height), 0));
  let y = 0;
  for (let rank = 0; rank < layers.length; rank++) {
    if (rank) y -= rowHeights[rank - 1] / 2 + options.layerSpacing + rowHeights[rank] / 2;
    for (const index of layers[rank]) { tick(); nodes[index].y = y; }
  }
  graph.rowHeights = rowHeights;
  return { coordinateSweeps: options.coordinateSweeps, coordinateBasePolicy: "Alternating neighbor barycenters with weighted isotonic separation" };
}
