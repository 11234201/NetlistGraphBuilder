import assert from "node:assert/strict";

// The two ABC exports name the same physical vertices differently. List the
// known correspondence, including the separate output uses of shared gates.
export const sharedConeDot = {
  Node1: "a", Node2: "b", Node3: "c", Node4: "d",
  Node5: "y", Node6: "shared", Node7: "masked",
  Node8: "new_n8", Node9: "new_n9", Node10: "new_n10", Node11: "new_n11",
  Node12: "new_n12", Node13: "y", Node14: "shared", Node15: "masked"
};

const ordered = rows => rows.map(row => JSON.stringify(row)).sort();
const named = (names, id) => Object.hasOwn(names, id) ? names[id] : id;

// Slot numbers are local to a numbering scheme. Check each set of IDs and
// slots before comparing the multiset of directed edges in source space.
function topology(nodes, edges) {
  const ids = new Map(nodes.map(({ id, kind, name }) => [id, kind + ":" + name]));
  assert.equal(ids.size, nodes.length);
  assert.equal(new Set(ids.values()).size, nodes.length);
  const connections = new Map();
  const incoming = new Map(nodes.map(node => [node.id, []]));
  for (const edge of edges) incoming.get(edge.target).push(edge);
  for (const node of nodes) {
    const inputs = incoming.get(node.id).sort((a, b) => a.slot - b.slot);
    assert.equal(inputs.length, { pi: 0, and: 2, po: 1 }[node.kind], ids.get(node.id));
    for (const [slot, edge] of inputs.entries()) {
      assert.equal(edge.slot, slot);
      assert.equal(edge.id, node.id + ":" + slot);
      assert.ok(ids.has(edge.source));
      if (slot) {
        const prev = inputs[slot - 1];
        assert.ok(prev.source < edge.source || prev.source === edge.source && prev.inverted <= edge.inverted);
      }
      connections.set(edge.id, [ids.get(edge.source), ids.get(edge.target), edge.inverted]);
    }
  }
  assert.equal(connections.size, edges.length);
  return { ids, connections };
}

// The fixtures use two-input gates and direct output ports. Verify original
// slot evidence against the parsed declaration, even after a fanin swap.
function sourceSlots({ model, source, format }, definitions) {
  const inputs = new Map();
  if (format === "abc-dot") {
    for (const { tail, head, attributes } of source.edges) {
      if (attributes.style === "invis") continue;
      if (!inputs.has(tail)) inputs.set(tail, []);
      inputs.get(tail).push(head);
    }
  } else {
    for (const row of source.declarations) if (row.directive === ".names") {
      inputs.set(row.arguments.at(-1), row.arguments.slice(0, -1));
    }
  }
  const slots = new Set();
  for (const edge of model.edges) {
    assert.equal(edge.sourceRefs.length, 1);
    const [ref] = edge.sourceRefs;
    const target = definitions.get(edge.target);
    const isPort = format === "blif" && target.kind === "po";
    const sources = isPort ? [target.name] : inputs.get(target.name);
    assert.equal(ref.targetId, target.name);
    assert.equal(ref.id, sources[ref.slot]);
    const signal = definitions.get(edge.source).sourceRefs.find(item => item.id === ref.id);
    assert.ok(signal);
    assert.equal(ref.inverted, edge.inverted);
    assert.equal(edge.inverted, Boolean(signal.inverted) !== ref.sourceInverted);
    slots.add(edge.target + ":" + ref.slot);
  }
  assert.equal(slots.size, model.edges.length);
}

export function fixtureTopology(imported, names = {}) {
  const { model, analysis } = imported;
  const definitions = new Map(model.nodes.map(node =>
    [node.id, { ...node, name: node.sourceRefs.find(ref => !ref.alias).id }]));
  sourceSlots(imported, definitions);
  const nodes = [...definitions.values()].map(node => ({ ...node, name: named(names, node.name) }));
  const { ids, connections } = topology(nodes, model.edges);
  const wires = list => ordered(list.map(id => connections.get(id)));
  return {
    nodes: ordered(nodes.map(node => [ids.get(node.id), node.kind === "and" ? null : node.label, node.level,
      analysis.fanout[node.id], wires(analysis.incoming[node.id]), wires(analysis.outgoing[node.id])])),
    edges: ordered([...connections.values()]),
    criticalNodes: analysis.criticalNodes.map(id => ids.get(id)).sort(),
    criticalEdges: wires(analysis.criticalEdges), depth: analysis.depth, counts: analysis.counts
  };
}

// Read the displayed source ID and the two independently rendered polarity
// indicators. No import or graph implementation is needed by release smoke.
export function sharedConeDrawing(snapshot, names = {}) {
  const nodes = snapshot.nodes.map(({ id, kind, title }) => {
    const [first, ...parts] = title.split(" · ");
    assert.ok(first.startsWith(kind + ": "));
    assert.equal(parts.at(-1), id);
    return { id, kind, name: named(names, first.slice(kind.length + 2)) };
  });
  const edges = snapshot.edges.map(({ id, endpoints, polarity }) => {
    const [, source, target, slot, phase] = /^(\w+) to (\w+), slot (\d+), (positive|inverted)$/.exec(endpoints);
    const inverted = phase === "inverted";
    assert.ok(polarity.length && polarity.every(dashed => dashed === inverted), id);
    return { id, source, target, slot: Number(slot), inverted };
  });
  const { ids, connections } = topology(nodes, edges);
  return { nodes: [...ids.values()].sort(), edges: ordered([...connections.values()]) };
}
