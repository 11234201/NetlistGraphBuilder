import { compareIds, freezeRecord, checkCancelled, PhaseError } from './protocol.js';
import { validateProperGraph } from './validate_proper.js';
import { crossingContext, createSweepCrossingCounter } from './crossing_counter.js';
import { distributePortRanks } from './port_ranks.js';
import { resolveOrderConstraints } from './order_constraints.js';
import {cohereBandIds,cohereLayoutUnits} from './group_sweep.js';
import { applyOrderChains, orderChainsByLayer, orderChainsAreMonotonic } from './order_chains.js';
import { compareJson } from './json_stream.js';

// Source-visible 0.07 perturbation, named here rather than mixed into arbitrary costs.
const BARYCENTER_PERTURBATION = 0.07;
const copyLayers = (layers) => layers.map((ids) => [...ids]);

// Each attempt permutes the same strings within each layer. The punctuation
// and all equal IDs have identical encodings. At the first differing ID the
// quoted JSON strings determine the result, even for a prefix or escape.
function earlierOrder(candidate, best) {
  for (let layer = 0; layer < candidate.length; layer++) {
    const left = candidate[layer], right = best[layer];
    for (let i = 0; i < left.length; i++) {
      if (left[i] !== right[i]) return compareJson(left[i], right[i]) < 0;
    }
  }
  return false;
}

function randomStream(digest, seed) {
  let state = (Number.parseInt(digest.slice(-8), 16) ^ seed) >>> 0;
  return () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296; };
}

// Port order and within-layer dependencies are fixed throughout a P3 run.
function prepareSweep(context, forward) {
  const dependencies = forward ? context.incoming : context.outgoing;
  const ranked = forward ? context.outgoing : context.incoming;
  const states = new Map(), portIndices = new Map();
  for (const node of context.nodes.values()) {
    const rankPorts = [];
    for (const port of node.ports) if (ranked.get(port.id).length) {
      rankPorts.push(portIndices.size);
      portIndices.set(port.id, portIndices.size);
    }
    states.set(node.id, { id: node.id, rankPorts, neighbors: [], visiting: false, value: undefined, sum: 0, degree: 0 });
  }
  // Keep dependency order (including repeated edges) for identical floating
  // point sums and random draws. Only in-layer neighbors require recursion.
  for (const node of context.nodes.values()) {
    const { neighbors } = states.get(node.id);
    for (const port of node.ports) {
      for (const edge of dependencies.get(port.id)) {
        const other = forward ? edge.sourceNodeId : edge.targetNodeId;
        neighbors.push(context.nodes.get(other).layer === node.layer ? states.get(other)
          : portIndices.get(forward ? edge.sourcePortId : edge.targetPortId));
      }
    }
  }
  const ranks = new Float64Array(portIndices.size);
  const portsFor = (id) => states.get(id).rankPorts;
  const assign = (index, position) => { ranks[index] = position; };
  return { states, ranks, order: [], rank: (ids, model) => distributePortRanks(ids, forward, model, portsFor, assign) };
}

function sortFreeLayer(layers, index, forward, first, model, sweep, random, constraints, groupContext, layoutUnits, chains) {
  const ids = layers[index], { states, ranks, order } = sweep;
  sweep.rank(layers[index + (forward ? -1 : 1)], model);
  // Reset the whole layer before following any local dependencies. Undefined
  // means not visited yet, null means visited without any ranked neighbors.
  // Only IDs escape this synchronous sort. Refill the scratch list in
  // current layer order so stable ties never depend on the previous layer.
  order.length = ids.length;
  for (let i = 0; i < ids.length; i++) {
    const state = states.get(ids[i]);
    state.value = undefined;
    order[i] = state;
  }
  const calculate = (state) => {
    if (state.value !== undefined) return;
    if (state.visiting) throw new PhaseError('p3', 'in-layer-cycle', [state.id]);
    state.visiting = true;
    let sum = 0, degree = 0;
    for (const neighbor of state.neighbors) {
      if (typeof neighbor === 'number') {
        sum += ranks[neighbor]; degree++;
      } else {
        calculate(neighbor); sum += neighbor.sum; degree += neighbor.degree;
      }
    }
    if (degree) sum += (random() - 0.5) * BARYCENTER_PERTURBATION;
    state.sum = sum; state.degree = degree;
    state.value = degree ? sum / degree : null;
    state.visiting = false;
  };
  for (const state of order) calculate(state);
  if (first) {
    let maximum = 0;
    for (const state of order) maximum = Math.max(maximum, state.value ?? 0);
    maximum += 2;
    for (const state of order) if (state.value === null) state.value = random() * maximum - 1;
  } else {
    // Interpolate each gap up to the next known value, including a trailing
    // gap where each successive step uses the updated previous value.
    let previous = -1;
    for (let i = 0; i < order.length;) {
      let end = i;
      while (end < order.length && order[end].value === null) end++;
      const next = order[end]?.value;
      while (i < end) {
        previous = (previous + (next ?? previous + 1)) / 2;
        order[i++].value = previous;
      }
      if (i < order.length) previous = order[i++].value;
    }
  }
  // Stable sort preserves the preceding order for equal barycenters.
  order.sort((a, b) => a.value - b.value);
  for (let i = 0; i < order.length; i++) ids[i] = order[i].id;
  const grouped=groupContext?(layoutUnits?cohereLayoutUnits:cohereBandIds)(ids,states,groupContext.bandsByRank.get(index)??[]):ids;
  layers[index] = applyOrderChains(resolveOrderConstraints(grouped, states, constraints), chains);
}

export function orderLayers(input, { signal, observe = true, orderingDigest, groupContext, layoutUnits = false } = {}) {
  validateProperGraph(input);
  for (const node of input.nodes) for (const port of node.ports) {
    if (!['WEST', 'EAST'].includes(port.side)) throw new PhaseError('p3', 'unsupported-flat-port-side', [port.id]);
  }
  const context = crossingContext(input, { cacheMutableQueries: false });
  const random = randomStream(orderingDigest ?? input.inputDigest, input.options.randomSeed);
  const sweeps = [prepareSweep(context, false), prepareSweep(context, true)];
  const scoreLayers = createSweepCrossingCounter(input, context);
  const constraints = input.orderConstraints ?? [];
  const chainsByLayer = orderChainsByLayer(input);
  for (const { before, after } of constraints) {
    if (!context.nodes.has(before) || !context.nodes.has(after)
      || context.nodes.get(before).layer !== context.nodes.get(after).layer) {
      throw new PhaseError('p3', 'invalid-order-constraint', [before, after]);
    }
  }
  let current = input.layers.map((layer) => [...layer.nodeIds]);
  if (constraints.length || chainsByLayer.size) {
    current = current.map((ids, index) => {
      const ordered = constraints.length ? resolveOrderConstraints(ids,
        new Map(ids.map((id, position) => [id, { sum: position, degree: 1, value: position }])), constraints) : ids;
      return applyOrderChains(ordered, chainsByLayer.get(index));
    });
  }
  let best = copyLayers(current), bestScore = scoreLayers(current);
  const events = [];
  if (current.length > 1) for (let attempt = 0; attempt < input.options.thoroughness; attempt++) {
    checkCancelled(signal);
    const model = attempt % 2 ? 'layer_total' : 'node_relative';
    let forward = random() < 0.5;
    const firstIndex = forward ? 0 : current.length - 1;
    const values = new Map(current[firstIndex].map((id) => [id, random()]));
    current[firstIndex].sort((a, b) => values.get(a) - values.get(b) || compareIds(a, b));
    if(groupContext)current[firstIndex]=(layoutUnits?cohereLayoutUnits:cohereBandIds)(current[firstIndex],
      new Map([...values].map(([id,value])=>[id,{value,degree:1}])),groupContext.bandsByRank.get(firstIndex)??[]);
    if (constraints.length) {
      current[firstIndex] = resolveOrderConstraints(current[firstIndex],
        new Map([...values].map(([id, value]) => [id, { sum: value, degree: 1, value }])), constraints);
    }
    current[firstIndex] = applyOrderChains(current[firstIndex], chainsByLayer.get(firstIndex));
    let retained = null, retainedScore = Infinity;
    let first = true;
    // Only strictly decreasing complete sweeps continue: integer crossing score supplies a termination proof.
    while (true) {
      checkCancelled(signal);
      for (let index = forward ? 1 : current.length - 2; forward ? index < current.length : index >= 0;
        index += forward ? 1 : -1) sortFreeLayer(current, index, forward, first, model, sweeps[Number(forward)], random, constraints, groupContext, layoutUnits, chainsByLayer.get(index));
      const score = scoreLayers(current);
      const improves = score < retainedScore;
      if (observe) events.push({ event: 'candidate', attempt, model, forward, crossings: score, retained: improves,
        layers: copyLayers(current) });
      if (!improves) { current = retained; break; }
      retained = copyLayers(current); retainedScore = score;
      if (score === 0) break;
      forward = !forward; first = false;
    }
    const improves = retainedScore < bestScore || retainedScore === bestScore
      && earlierOrder(retained, best);
    if (observe) events.push({ event: 'attempt', attempt, model, crossings: retainedScore, retained: improves });
    if (improves) { best = copyLayers(retained); bestScore = retainedScore; }
    current = copyLayers(retained);
    if (bestScore === 0) break;
  }
  const positions = new Map(best.flatMap((ids) => ids.map((id, order) => [id, order])));
  if (constraints.some(({ before, after }) => positions.get(before) >= positions.get(after))) {
    throw new PhaseError('p3', 'unsatisfied-order-constraint');
  }
  if (!orderChainsAreMonotonic({...input, layers:best.map((nodeIds, index) => ({index,nodeIds}))}, chainsByLayer)) {
    throw new PhaseError('p3', 'unsatisfied-order-chain');
  }
  const result = { ...input, phase: 'p3', nodes: input.nodes.map((node) => ({ ...node, order: positions.get(node.id) })),
    layers: best.map((nodeIds, index) => ({ index, nodeIds })), phaseData: { crossings: bestScore, events,
      perturbationKey: `${orderingDigest ?? input.inputDigest}:${input.options.randomSeed}`,
      portOrders: input.nodes.map((node) => ({ nodeId: node.id, portIds: node.ports.map((port) => port.id) })) } };
  validateProperGraph(result);
  return freezeRecord(result);
}
