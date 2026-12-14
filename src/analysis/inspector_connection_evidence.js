// A folded edge carries the selected assignment chain, including its
// direction. Other nets on the same physical pin are not interchangeable.
// Long chains can share a parent table. Memoize their common prefixes so
// inspecting a fanout does not walk the whole chain for every load.
export function createFoldedPinSource(graph) {
  let assignments, parents;
  const resolved = new Map();
  return edge => {
    const ids = edge.collapsedAliasNodeIds, head = ids?.[0] ?? edge.collapsedAliasHead;
    if (head == null || !graph.aliases?.length) return null;
    if (!assignments) {
      assignments = new Map();
      for (const pair of graph.aliases) {
        assignments.set(pair.nodeId, assignments.has(pair.nodeId) ? null : pair);
      }
      parents = new Map(graph.collapsedAliasParents || []);
    }
    if (assignments.get(head)?.lhs !== edge.net) return null;
    const path = [];
    let id = head, source = null;
    while (id != null && !resolved.has(id)) {
      const pair = assignments.get(id);
      if (!pair?.rhs) break;
      resolved.set(id, null);
      path.push(id);
      const next = ids ? ids[path.length] : parents.get(id);
      if (next == null) { source = pair.rhs; break; }
      if (assignments.get(next)?.lhs !== pair.rhs) break;
      id = next;
    }
    source ??= resolved.get(id) ?? null;
    for (const member of path) resolved.set(member, source);
    return source;
  };
}

export function pinSlotEvidence(rawPin, pin, lane) {
  return {
    rawPin, terminalId: pin,
    ...(lane?.sequenceIndex !== undefined && { sequenceIndex: lane.sequenceIndex }),
    ...(lane?.connectionIndex !== undefined && { connectionIndex: lane.connectionIndex }),
    ...(lane?.connectionRepetitions?.length && { connectionRepetitions: lane.connectionRepetitions })
  };
}

export function endpointScope(node) {
  return {
    ...(node?.operatorInfo?.origin && { origin: node.operatorInfo.origin, nodeLabel: node.label }),
    ...(node?.ref?.occurrencePath && { occurrencePath: node.ref.occurrencePath })
  };
}

// A net can touch several pins on one cell. Index only visited cells, once
// for this inspection, and retain the declared port identity for bit nodes.
export function createEndpointReader() {
  const slots = new Map();
  return (node, pin) => {
    const port = node.kind === "input" || node.kind === "output";
    if (node.kind === "cell" && !slots.has(node)) {
      const pins = new Map((node.portDescriptors || []).map(descriptor => [descriptor.pin, descriptor]));
      for (const lane of node.pinEndpoints || []) pins.set(lane.pin, lane);
      slots.set(node, pins);
    }
    const lane = slots.get(node)?.get(pin);
    const rawPin = port ? node.ref?.parentName || node.ref?.name : lane?.rawPin || pin;
    return {
      nodeId: node.id, kind: node.kind, pin, ...pinSlotEvidence(rawPin, pin, lane),
      ...endpointScope(node),
      ...(port && node.ref?.bitIndex !== undefined && { bitIndex: node.ref.bitIndex })
    };
  };
}

// Derive group evidence from exactly the edges that matched each slot.
// A name alone cannot prove an interval, raw terminal or navigable edge.
export function inspectPinGroupEvidence(slotEdges, connections, nodeById) {
  const netSpans = Object.create(null), terminals = Object.create(null);
  const linked = slotEdges.map(edges => {
    for (const { net, signalSpan: span } of edges) {
      if (!Object.hasOwn(netSpans, net)) netSpans[net] = span || null;
      const prior = netSpans[net];
      if (prior && (!span || prior.signalId !== span.signalId || prior.left !== span.left || prior.right !== span.right)) {
        netSpans[net] = null;
      }
    }
    return edges.length > 0;
  });
  for (const row of connections) {
    for (const { id, terminalId } of row.peerTargets) {
      if (!terminalId) continue;
      const pins = terminals[id] ??= Object.create(null);
      pins[terminalId] = null;
    }
  }
  for (const [id, pins] of Object.entries(terminals)) {
    const node = nodeById.get(id);
    for (const { pin, rawPin, pinDisplayName } of node?.pinEndpoints || []) {
      if (Object.hasOwn(pins, pin)) pins[pin] = { rawPin, label: node.label + "." + (pinDisplayName || rawPin) };
    }
  }
  return { linked, netSpans, terminals };
}

// Keep query labels and targets intact for remote consumers. Carry only
// the declarations and placeholders referenced by this selection.
export function inspectPortLabels(connections, nodeById) {
  const labels = Object.create(null);
  for (const row of connections) {
    for (const target of row.peerTargets || []) {
      const node = nodeById.get(target.id);
      if (node && ["input", "output", "implicit"].includes(node.kind)) {
        labels[node.id] = { kind: node.kind, name: node.label,
          ...(node.ref?.parentName && { declaration: node.ref.rootDisplayName || node.ref.parentName }) };
      }
    }
  }
  return labels;
}

export function adapterEndpointLabel(node, pin) {
  const port = node.kind === "input" || node.kind === "output";
  // The projected port label already includes the displayed bit selection.
  return port || !pin ? node.label : node.label + "." + pin;
}

// A tap still navigates to its displayed Split/Join. Only the recorded
// terminal can qualify its name, never a guess from an id or wire label.
export function qualifyAdapterTarget(target, node, nodeById) {
  const adapter = node.busAdapter;
  const terminal = adapter && nodeById.get(adapter.nodeId);
  return terminal?.label ? { ...target, terminalLabel: adapterEndpointLabel(terminal, adapter.pin) } : target;
}
