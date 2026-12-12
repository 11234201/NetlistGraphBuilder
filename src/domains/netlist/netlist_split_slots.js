// Keep short holes visible for bit-level inspection. Longer runs occupy one
// tap only when their original bit order can be represented by one range.
const MINIMUM_UNUSED_RANGE = 8;

// A folded assignment may rename or reorder every signal on the load side.
// Match the original driving port / cell pin, never the displayed net name.
export function createSplitLoadReader(fullGraph, displayNodes, unroutedNets) {
  if (fullGraph.view?.mode === "focused") return () => null;
  const ambiguous = new Set(fullGraph.ambiguousAliasInputs);
  const unrouted = new Set(unroutedNets);
  const inputs = new Map(), inputLanes = new Map(), cellPins = new Map();
  for (const node of displayNodes.values()) {
    if (node.kind === "input" && node.logicalNodeIds) {
      inputs.set(node.ref.name, { range: node.ref.range, positions: new Set(), loaded: new Map() });
    }
  }
  for (const node of fullGraph.nodes) {
    if (node.kind === "cell" && node.pinEndpoints?.length) {
      const displayed = displayNodes.get(node.id);
      if (displayed?.portDescriptors?.some(port => port.busWidth > 1 && port.direction !== "input")) {
        // A provider may supply a separately built neighborhood. A matching
        // cell ID alone does not establish that the output lanes correspond.
        const originals = displayed.pinEndpoints === node.pinEndpoints ? null
          : new Map(node.pinEndpoints.map(endpoint => [endpoint.pin, endpoint]));
        cellPins.set(node.id, { originals, connected: new Map() });
      }
    }
    if (node.kind !== "input") continue;
    const input = inputs.get(node.ref?.parentName);
    if (!input || ambiguous.has(node.ref.name)) continue;
    const { range, sequenceIndex } = node.ref;
    if (range?.msb !== input.range.msb || range?.lsb !== input.range.lsb ||
        !Number.isSafeInteger(sequenceIndex) || sequenceIndex < 0 || sequenceIndex >= range.width) continue;
    input.positions.add(sequenceIndex);
    inputLanes.set(node.id, { input, sequenceIndex });
  }
  function recordLoad(loads, key, net) {
    // Explicitly excluded branches are in the query, even if another load
    // of this same bit also lies outside it.
    if (unrouted.has(net)) loads.set(key, "unrouted");
    else if (!loads.has(key)) loads.set(key, "connected");
  }
  for (const edge of fullGraph.edges) {
    const lane = inputLanes.get(edge.source);
    if (lane) recordLoad(lane.input.loaded, lane.sequenceIndex, edge.net);
    const pins = cellPins.get(edge.source);
    if (pins) recordLoad(pins.connected, edge.sourcePin, edge.net);
  }
  return (node, endpoints, width) => {
    const input = node.kind === "input" && inputs.get(node.ref.name);
    if (input) return input.positions.size === width ? input.loaded : null;
    const pins = cellPins.get(node.id);
    if (!pins || endpoints.length !== width) return null;
    const positions = new Set(), loaded = new Map();
    for (const endpoint of endpoints) {
      const position = endpoint.sequenceIndex;
      if (endpoint.unresolved || ambiguous.has(endpoint.name) || endpoint.width !== 1 || !Number.isSafeInteger(position) ||
          position < 0 || position >= width) return null;
      if (pins.originals) {
        const original = pins.originals.get(endpoint.pin);
        if (original?.sequenceIndex !== position || original.rawPin !== endpoint.rawPin ||
            original.name !== endpoint.name || original.width !== endpoint.width) return null;
      }
      positions.add(position);
      if (pins.connected.has(endpoint.pin)) loaded.set(position, pins.connected.get(endpoint.pin));
    }
    return positions.size === width ? loaded : null;
  };
}

// Visible branches (including Focused continuations) always win. Only
// inspect holes in their union, without expanding compact wide declarations.
export function planSplitGaps(slots, width, { limit, readLoads, focused, labelRange }) {
  const empty = [], hidden = [];
  let covered = 0, loaded, compact = false;
  for (const slot of slots) {
    if (!gap(covered, slot.position)) return null;
    covered = Math.max(covered, slot.position + slot.width);
  }
  if (!gap(covered, width)) return null;
  return { empty, hidden, compact };

  function gap(start, end) {
    if (start >= end) return true;
    if (loaded === undefined) loaded = readLoads();
    if (!loaded) {
      if (!focused) return append(start, end, null);
      compact = true;
      return true;
    }
    // A non-null map requires a complete, already materialized sequence.
    while (start < end) {
      const state = loaded.get(start);
      let next = start + 1;
      while (next < end && loaded.get(next) === state) next++;
      if (!append(start, next, state ?? "unused")) return false;
      start = next;
    }
    return true;
  }

  function append(start, end, state) {
    const hide = focused && state !== "unused";
    const status = state === "connected" ? (focused ? "outside-view" : null) : state;
    const length = end - start;
    const range = (hide || state === "unused" && length >= MINIMUM_UNUSED_RANGE) && labelRange(start, length);
    const count = range ? 1 : length;
    if (count > limit - empty.length - hidden.length) return false;
    if (hide || count < length) compact = true;
    for (let position = start; position < start + count; position++) {
      const rangeLabel = range || labelRange(position, 1) || `slot ${position}`;
      if (hide) hidden.push({ sourceSequencePosition: position, rangeLabel, status });
      else empty.push({ position, width: range ? length : 1, branches: [], rangeLabel, status });
    }
    return true;
  }
}
