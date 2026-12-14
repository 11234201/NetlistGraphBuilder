import { compareIds, freezeRecord, checkCancelled, PhaseError } from './protocol.js';
import { validateProperGraph } from './validate_proper.js';
import { indexedSweepCounter } from './crossing_counter.js';
import { createSweepIndex, createBarycenters } from './sweep_index.js';
import { resolveOrderConstraints } from './order_constraints.js';
import {cohereBandIds,cohereLayoutUnits} from './group_sweep.js';
import { applyOrderChains, orderChainsByLayer, orderChainsAreMonotonic } from './order_chains.js';
import { compareJson } from './json_stream.js';
import { isPrivateExpansion, isProperSnapshot } from './proper_graph.js';

const ordered = new WeakSet();
export function isOrderSnapshot(graph) {
  return ordered.has(graph);
}

// Source-visible 0.07 perturbation, named here rather than mixed into arbitrary costs.
const BARYCENTER_PERTURBATION = 0.07;
const copyLayers = (layers) => layers.map((ids) => [...ids]);

// Each attempt permutes the same strings within each layer. The punctuation
// and all equal IDs have identical encodings. At the first differing ID the
// quoted JSON strings determine the result, even for a prefix or escape.
function earlierOrder(candidate, best, nodes) {
  for (let layer = 0; layer < candidate.length; layer++) {
    const left = candidate[layer], right = best[layer];
    for (let i = 0; i < left.length; i++) {
      if (left[i] !== right[i]) return compareJson(nodes[left[i]].id, nodes[right[i]].id) < 0;
    }
  }
  return false;
}

function randomStream(digest, seed) {
  let state = (Number.parseInt(digest.slice(-8), 16) ^ seed) >>> 0;
  return () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296; };
}

export function orderLayers(input, { signal, observe = true, orderingDigest, groupContext, layoutUnits = false } = {}) {
  validateProperGraph(input);
  for (const node of input.nodes) for (const port of node.ports) {
    if (!['WEST', 'EAST'].includes(port.side)) throw new PhaseError('p3', 'unsupported-flat-port-side', [port.id]);
  }
  const context = createSweepIndex(input);
  const { nodes, byId } = context;
  const toIds = layer => layer.map(i => nodes[i].id);
  const toSlots = ids => ids.map(id => byId.get(id));
  const random = randomStream(orderingDigest ?? input.inputDigest, input.options.randomSeed);
  const sweep = createBarycenters(context, random, BARYCENTER_PERTURBATION);
  const scoreLayers = indexedSweepCounter(input, context);
  const constraints = input.orderConstraints ?? [];
  const chainsByLayer = orderChainsByLayer(input);
  const constraintsByLayer = new Map();
  for (const pair of constraints) {
    const { before, after } = pair;
    const rank = nodes[byId.get(before)]?.layer;
    if (rank === undefined || rank !== nodes[byId.get(after)]?.layer) {
      throw new PhaseError('p3', 'invalid-order-constraint', [before, after]);
    }
    if (!constraintsByLayer.has(rank)) constraintsByLayer.set(rank, []);
    constraintsByLayer.get(rank).push(pair);
  }
  // Adapt to public identifiers only on layers that use an explicit rule.
  function enforce(layer, index) {
    const bands = groupContext?.bandsByRank.get(index);
    const local = constraintsByLayer.get(index), chains = chainsByLayer.get(index);
    if (!bands && !local && !chains) return layer;
    let ids = toIds(layer);
    if (bands) ids = (layoutUnits ? cohereLayoutUnits : cohereBandIds)(ids, sweep.states, bands);
    if (local) ids = resolveOrderConstraints(ids, sweep.states, local);
    return toSlots(applyOrderChains(ids, chains));
  }
  let current = input.layers.map((layer) => [...layer.nodeIds]);
  if (constraints.length || chainsByLayer.size) {
    current = current.map((ids, index) => {
      const ordered = constraints.length ? resolveOrderConstraints(ids,
        new Map(ids.map((id, position) => [id, { sum: position, degree: 1, value: position }])), constraints) : ids;
      return applyOrderChains(ordered, chainsByLayer.get(index));
    });
  }
  current = current.map(toSlots);
  let best = copyLayers(current), bestScore = scoreLayers(current);
  const events = [];
  if (current.length > 1) for (let attempt = 0; attempt < input.options.thoroughness; attempt++) {
    checkCancelled(signal);
    const model = attempt % 2 ? 'layer_total' : 'node_relative';
    let forward = random() < 0.5;
    const firstIndex = forward ? 0 : current.length - 1;
    const values = sweep.value;
    for (const slot of current[firstIndex]) {
      values[slot] = random();
      sweep.degree[slot] = 1;
      sweep.sum[slot] = values[slot];
    }
    current[firstIndex].sort((a, b) => values[a] - values[b] || compareIds(nodes[a].id, nodes[b].id));
    current[firstIndex] = enforce(current[firstIndex], firstIndex);
    let retained = null, retainedScore = Infinity;
    let first = true;
    // Only strictly decreasing complete sweeps continue: integer crossing score supplies a termination proof.
    while (true) {
      checkCancelled(signal);
      for (let index = forward ? 1 : current.length - 2; forward ? index < current.length : index >= 0;
        index += forward ? 1 : -1) {
        sweep.sort(current[index], current[index + (forward ? -1 : 1)], forward, first, model);
        current[index] = enforce(current[index], index);
      }
      const score = scoreLayers(current);
      const improves = score < retainedScore;
      if (observe) events.push({ event: 'candidate', attempt, model, forward, crossings: score, retained: improves,
        layers: current.map(toIds) });
      if (!improves) break;
      // Only a strictly better sweep can replace the retained buffer.
      // Keep observer copies and the best attempt independent.
      if (!retained) retained = copyLayers(current);
      else for (let i = 0; i < current.length; i++) {
        const a = current[i], b = retained[i];
        for (let j = 0; j < a.length; j++) b[j] = a[j];
      }
      retainedScore = score;
      if (score === 0) break;
      forward = !forward; first = false;
    }
    const improves = retainedScore < bestScore || retainedScore === bestScore
      && earlierOrder(retained, best, nodes);
    if (observe) events.push({ event: 'attempt', attempt, model, crossings: retainedScore, retained: improves });
    if (improves) { best = retained; bestScore = retainedScore; }
    current = improves ? copyLayers(retained) : retained;
    if (bestScore === 0) break;
  }
  const positions = new Uint32Array(nodes.length);
  for (const layer of best) for (let i = 0; i < layer.length; i++) positions[layer[i]] = i;
  best = best.map(toIds);
  if (constraints.some(({ before, after }) => positions[byId.get(before)] >= positions[byId.get(after)])) {
    throw new PhaseError('p3', 'unsatisfied-order-constraint');
  }
  if (!orderChainsAreMonotonic({...input, layers:best.map((nodeIds, index) => ({index,nodeIds}))}, chainsByLayer)) {
    throw new PhaseError('p3', 'unsatisfied-order-chain');
  }
  // The merge replaces phaseData. Only emit a second copy of every port ID
  // when a consumer can inspect it, without changing node or port order.
  const evidence = observe !== false || !isPrivateExpansion(input);
  const result = { ...input, phase: 'p3', nodes: nodes.map((node, slot) => ({ ...node, order: positions[slot] })),
    layers: best.map((nodeIds, index) => ({ index, nodeIds })), phaseData: { crossings: bestScore, events,
      perturbationKey: `${orderingDigest ?? input.inputDigest}:${input.options.randomSeed}`,
      ...(evidence && { portOrders: input.nodes.map(node => ({ nodeId: node.id, portIds: node.ports.map(port => port.id) })) }) } };
  validateProperGraph(result);
  freezeRecord(result);
  if (isProperSnapshot(input)) ordered.add(result);
  return result;
}
