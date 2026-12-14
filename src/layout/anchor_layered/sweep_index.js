import { PhaseError } from './protocol.js';
import { IdMap } from './id_map.js';
import { addPortSlot } from './port_index.js';
import { isPrivateExpansion } from './proper_graph.js';
import { validateProperGraph, validateSweepInput } from './validate_proper.js';

// The two directed adjacency lists share one numbering of nodes and ports.
// A port's incident segments are filled in input edge order, including all
// parallel branches. Ports themselves remain in their declared sweep order.
function adjacency(from, to, count) {
  const offset = new Uint32Array(count + 1);
  for (const id of from) offset[id + 1]++;
  for (let i = 1; i <= count; i++) offset[i] += offset[i - 1];
  const other = new Uint32Array(from.length);
  // Fill backwards so offsets double as cursors without disturbing order.
  for (let i = from.length - 1; i >= 0; i--) other[--offset[from[i] + 1]] = to[i];
  offset.copyWithin(0, 1);
  offset[count] = other.length;
  return { offset, other };
}

// P3 validates every submission before reading sides, including the second
// ordering pass for groups. Only private, immutable expansion records keep
// the same IDs between validation and adjacency construction.
export function createOrderIndex(input, observe) {
  let slots;
  if (observe === false && isPrivateExpansion(input)) slots = validateSweepInput(input);
  else validateProperGraph(input);
  for (const node of input.nodes) for (const port of node.ports) {
    if (!['WEST', 'EAST'].includes(port.side)) throw new PhaseError('p3', 'unsupported-flat-port-side', [port.id]);
  }
  if (!slots) return createSweepIndex(input);
  const { nodes, edges } = input;
  const start = new Uint32Array(nodes.length + 1);
  for (let i = 0; i < nodes.length; i++) start[i + 1] = start[i] + nodes[i].ports.length;
  return assembleIndex(nodes, edges, slots.byId, start, slots.ports);
}

// A smaller page width lets differential tests cross the same boundaries
// without allocating millions of ports. It never changes the ordinal order.
export function createSweepIndex(graph, portPageSize) {
  const { nodes, edges } = graph;
  const byId = new IdMap(), start = new Uint32Array(nodes.length + 1);
  let ports = new Map();
  for (let i = 0; i < nodes.length; i++) {
    byId.set(nodes[i].id, i);
    for (const port of nodes[i].ports) ports = addPortSlot(ports, port.id, ports.size, true, portPageSize);
    start[i + 1] = ports.size;
  }
  return assembleIndex(nodes, edges, byId, start, ports);
}

function assembleIndex(nodes, edges, byId, start, ports) {
  const owner = new Uint32Array(ports.size);
  for (let i = 0; i < nodes.length; i++) owner.fill(i, start[i], start[i + 1]);
  const source = new Uint32Array(edges.length), target = new Uint32Array(edges.length);
  for (let i = 0; i < edges.length; i++) {
    source[i] = ports.get(edges[i].sourcePortId);
    target[i] = ports.get(edges[i].targetPortId);
  }
  const incoming = adjacency(target, source, ports.size), outgoing = adjacency(source, target, ports.size);
  return { nodes, byId, start, owner, incoming, outgoing, source, target };
}

const fresh = 0, visiting = 1, missing = 2, ranked = 3;

export function createBarycenters(index, random, perturbation) {
  const { nodes, byId, start, owner, incoming, outgoing } = index;
  const ranks = new Float64Array(owner.length);
  const flags = new Uint8Array(nodes.length);
  const sum = new Float64Array(nodes.length), degree = new Float64Array(nodes.length);
  const value = new Float64Array(nodes.length);
  const states = {
    has: id => byId.has(id),
    get(id) {
      const i = byId.get(id);
      return { sum: sum[i], degree: degree[i], value: value[i] };
    }
  };

  function rank(ids, forward, model) {
    const { offset } = forward ? outgoing : incoming;
    let consumed = 0;
    for (const id of ids) {
      const from = start[id], end = start[id + 1];
      let count = 0;
      for (let p = from; p < end; p++) if (offset[p] !== offset[p + 1]) count++;
      const increment = model === 'node_relative' ? 1 / (count + 1) : 1;
      let position = forward ? consumed + increment : consumed + count * increment;
      for (let p = from; p < end; p++) if (offset[p] !== offset[p + 1]) {
        ranks[p] = position;
        position += forward ? increment : -increment;
      }
      consumed += model === 'node_relative' ? 1 : count;
    }
  }

  function calculate(id, dependencies) {
    if (flags[id] === visiting) throw new PhaseError('p3', 'in-layer-cycle', [nodes[id].id]);
    if (flags[id] !== fresh) return;
    flags[id] = visiting;
    const { offset, other } = dependencies;
    let total = 0, count = 0;
    // Keep in-layer recursion interleaved with fixed-port additions, so
    // rounding and the exact positions of random draws stay unchanged.
    for (let j = offset[start[id]]; j < offset[start[id + 1]]; j++) {
      const port = other[j], neighbor = owner[port];
      if (nodes[neighbor].layer === nodes[id].layer) {
        calculate(neighbor, dependencies);
        total += sum[neighbor];
        count += degree[neighbor];
      } else {
        total += ranks[port];
        count++;
      }
    }
    if (count) total += (random() - 0.5) * perturbation;
    sum[id] = total;
    degree[id] = count;
    flags[id] = count ? ranked : missing;
    value[id] = count ? total / count : 0;
  }

  function sort(ids, fixed, forward, first, model) {
    rank(fixed, forward, model);
    for (const id of ids) flags[id] = fresh;
    const dependencies = forward ? incoming : outgoing;
    for (const id of ids) calculate(id, dependencies);
    if (first) {
      let maximum = 0;
      for (const id of ids) maximum = Math.max(maximum, value[id]);
      maximum += 2;
      for (const id of ids) if (flags[id] === missing) value[id] = random() * maximum - 1;
    } else {
      let previous = -1;
      for (let i = 0; i < ids.length;) {
        let end = i;
        while (end < ids.length && flags[ids[end]] === missing) end++;
        while (i < end) {
          previous = (previous + (end === ids.length ? previous + 1 : value[ids[end]])) / 2;
          value[ids[i++]] = previous;
        }
        if (i < ids.length) previous = value[ids[i++]];
      }
    }
    ids.sort((a, b) => value[a] - value[b]);
  }
  return { states, sort, value, degree, sum };
}
