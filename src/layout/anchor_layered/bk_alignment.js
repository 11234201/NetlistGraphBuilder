import { compareIds,PhaseError } from './protocol.js';
import { getNodeSeparation } from './node_separation.js';
import { IdMap, isLongId } from './id_map.js';
import { addPortSlot } from './port_index.js';

// These four indexes are private until the neighborhood is complete. Hand
// each short prefix to IdMap only once, without re-reading the graph. Keep
// native Maps for observers, including their key and iteration behavior.
function indexEntry(index, id, value, observe) {
  if (!observe && isLongId(id) && index instanceof Map) index = IdMap.takeShortMap(index);
  return index.set(id, value);
}

export function buildNeighborhood(graph, { observe = true } = {}) {
  let nodes = new Map(), ports = new Map(), incident = new Map();
  for (const node of graph.nodes) {
    nodes = indexEntry(nodes, node.id, node, observe);
    incident = indexEntry(incident, node.id, [], observe);
    for (const port of node.ports) ports = addPortSlot(ports, port.id, port, !observe);
  }
  // Give each P3 position a stable slot once. All four sweeps share the same
  // neighbourhood, but each candidate owns its alignment and coordinate arrays.
  const rows = [];
  let byId = new Map();
  const layers = graph.layers.map((layer) => layer.nodeIds.map((id, position) => {
    const row = { id, position, index: rows.length, node: nodes.get(id), left: [], right: [] };
    rows.push(row);
    byId = indexEntry(byId, id, row, observe);
    return row;
  }));
  function nodeValues(values) {
    // Keep the full ordered Maps for phase observers and direct BK probes.
    if (observe) return new Map(rows.map(({ id }, i) => [id, values[i]]));
    return {
      get(id) { return values[byId.get(id).index]; },
      set(id, value) { values[byId.get(id).index] = value; }
    };
  }
  for (const edge of graph.edges) {
    incident.get(edge.sourceNodeId).push(edge); incident.get(edge.targetNodeId).push(edge);
    if (edge.segmentKind === 'inter_layer') {
      const source = byId.get(edge.sourceNodeId), target = byId.get(edge.targetNodeId);
      target.left.push({ other: source, edge });
      source.right.push({ other: target, edge });
    }
  }
  // ThresholdStrategy consumes the first eligible incoming/outgoing edge in
  // node-port order. Global logical-edge order must not override P3's fixed
  // clockwise ports; canonical edge IDs resolve ties within one owned port.
  for (const [nodeId, entries] of incident) {
    if (entries.length < 2) continue;
    const ownedPort = (edge) => ports.get(edge.sourceNodeId === nodeId ? edge.sourcePortId : edge.targetPortId);
    entries.sort((a, b) => ownedPort(a).order - ownedPort(b).order || compareIds(a.id, b.id));
  }
  for (const side of ['left', 'right']) for (const row of rows) {
    const entries = row[side];
    if (!entries.length) continue;
    let maximum = 0;
    for (const { edge } of entries) maximum = Math.max(maximum, edge.straightnessPriority ?? 0);
    let count = 0;
    for (const entry of entries) if ((entry.edge.straightnessPriority ?? 0) === maximum) entries[count++] = entry;
    entries.length = count;
    if (count > 1) entries.sort((a,b) => a.other.position - b.other.position || compareIds(a.edge.id,b.edge.id));
  }
  const marked = new Set();
  const inner = (row) => row.node.kind === 'long_edge' && row.left.some(({ other }) => other.node.kind === 'long_edge');
  for (let layer = 2; layer < layers.length; layer++) {
    const members = layers[layer];
    let lowerBound = 0, pending = 0;
    for (let i = 0; i < members.length; i++) {
      const row = members[i], isInner = inner(row);
      if (i === members.length - 1 || isInner) {
        const upperBound = isInner ? row.left[0].other.position : layers[layer - 1].length - 1;
        while (pending <= i) {
          const candidate = members[pending++];
          if (!inner(candidate)) for (const { other, edge } of candidate.left) {
            const index = other.position;
            if (index < lowerBound || index > upperBound) marked.add(edge.id);
          }
        }
        lowerBound = upperBound;
      }
    }
  }
  return { graph, nodes, ports, rows, byId, layers, nodeValues, incident, marked, observe };
}

export function alignBlocks(context, horizontal, vertical) {
  return alignCandidate(context, horizontal, vertical);
}

// One placeNodes call owns this function. Only temporary arrays can cross
// directions: each submitted candidate keeps its own maps or ordinal values.
// A nested call falls back to isolated storage while the scratch is on loan.
export function createPlacementAligner() {
  let available = {};
  return (context, horizontal, vertical) => {
    const scratch = available;
    available = undefined;
    try { return alignCandidate(context, horizontal, vertical, scratch); }
    finally { available = scratch; }
  };
}

function temporary(scratch, key, Type, length, empty) {
  const previous = scratch?.[key];
  if (previous && previous.length === length) return previous.fill(empty);
  const values = new Type(length);
  if (scratch) scratch[key] = values;
  return values;
}

function alignCandidate(context, horizontal, vertical, scratch) {
  const { rows, nodeValues } = context;
  const root = rows.slice(), align = rows.slice(), innerShift = new Float64Array(rows.length);
  const matched = temporary(scratch, 'matched', Array, rows.length, undefined);
  const onlyDummies = new Array(rows.length).fill(true);
  const alignmentEdges = new Map(), blockSize = new Map();
  const left = horizontal === 'LEFT', up = vertical === 'UP';
  const layers = left ? [...context.layers].reverse() : context.layers;
  for (const layer of layers) {
    let boundary = up ? Infinity : -1;
    for (let i = 0; i < layer.length; i++) {
      const row = layer[up ? layer.length - 1 - i : i];
      const neighbors = left ? row.right : row.left;
      if (!neighbors.length) continue;
      const low = Math.floor((neighbors.length - 1) / 2), high = Math.ceil((neighbors.length - 1) / 2);
      for (let offset = 0; offset <= high - low; offset++) {
        const { other, edge } = neighbors[up ? high - offset : low + offset];
        if (align[row.index] === row && !context.marked.has(edge.id)
          && (up ? boundary > other.position : boundary < other.position)) {
          const block = root[other.index];
          align[other.index] = row;
          root[row.index] = align[row.index] = block;
          matched[other.index] = edge;
          if (context.observe) alignmentEdges.set(other.id, edge);
          onlyDummies[block.index] = onlyDummies[block.index] && row.node.kind === 'long_edge';
          boundary = other.position;
        }
      }
    }
  }
  const blocks = new Map(), seen = temporary(scratch, 'seen', Uint8Array, rows.length, 0);
  for (const row of rows) if (root[row.index] === row) {
    const members = [row];
    let next = align[row.index];
    while (next !== row) {
      if (!next || seen[next.index] || root[next.index] !== row)
        throw new PhaseError('p4', 'invalid-alignment-cycle', [row.id, next?.id]);
      seen[next.index] = 1;
      members.push(next);
      next = align[next.index];
    }
    const node = row.node;
    let above = node.margins.top, below = node.height + node.margins.bottom;
    for (let i = 1; i < members.length; i++) {
      const previous = members[i - 1], current = members[i];
      const edge = matched[previous.index];
      const source = context.ports.get(edge.sourcePortId), target = context.ports.get(edge.targetPortId);
      const difference = (source.y + source.anchor.y - target.y - target.anchor.y) * (horizontal === 'LEFT' ? -1 : 1);
      const shift = innerShift[previous.index] + difference;
      innerShift[current.index] = shift;
      const member = current.node;
      above = Math.max(above, member.margins.top - shift);
      below = Math.max(below, shift + member.height + member.margins.bottom);
    }
    for (let i = 0; i < members.length; i++) {
      innerShift[members[i].index] += above;
      members[i] = members[i].id;
    }
    blocks.set(row.id, members);
    blockSize.set(row.id, above + below);
  }
  // The placement path owns the two slices. After every cycle has been
  // checked, their row references can become the candidate's final IDs.
  // Keep the original conversion for standalone calls with custom contexts.
  function ids(values) {
    if (!scratch) return values.map(row => row.id);
    for (let i = 0; i < values.length; i++) values[i] = values[i].id;
    return values;
  }
  return { horizontal, vertical, root: nodeValues(ids(root)), align: nodeValues(ids(align)),
    innerShift: nodeValues(innerShift), blockSize, blocks, onlyDummies: nodeValues(onlyDummies), alignmentEdges };
}

export function verticalSpacing(a, b, options) {
  const dummyCount = Number(a.kind === 'long_edge') + Number(b.kind === 'long_edge');
  return dummyCount === 2 ? options.edgeEdgeSpacing : dummyCount === 1 ? options.edgeNodeSpacing
    : getNodeSeparation(a, b, options.nodeNodeSpacing);
}
