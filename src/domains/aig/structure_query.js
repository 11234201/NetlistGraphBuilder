const cache = new WeakMap();
export const AIG_BLOCK_NAMES = Object.freeze({ xor: "XOR2", xnor: "XNOR2", mux: "MUX2" });

// A pair can span many nodes. Listing it or asking about nearby blocks
// should not walk every witness path in the analysis.
function indexMembers(results) {
  const membership = new Map();
  function add(ids, resultId) {
    for (const id of ids) {
      if (!membership.has(id)) membership.set(id, new Set());
      membership.get(id).add(resultId);
    }
  }
  for (const result of results) {
    if (result.category === "block") {
      add(result.nodeIds, result.id);
      add(result.boundaryIds, result.id);
    } else {
      for (const path of result.paths) add(path.nodeIds, result.id);
    }
  }
  return membership;
}

export function createStructureQuery(data) {
  if (!data) return null;
  if (cache.has(data)) return cache.get(data);
  const results = [...data.blocks.results, ...data.reconvergence.results], byId = new Map(results.map((result) => [result.id, result]));
  const memberships = new Map(), roots = new Map(), types = new Map();
  for (const result of data.blocks.results) {
    if (!roots.has(result.rootId)) roots.set(result.rootId, []);
    roots.get(result.rootId).push(result);
    if (!types.has(result.kind)) types.set(result.kind, []);
    types.get(result.kind).push(result);
  }
  // Retain only the inspected cut. Overlapping cuts can share large fanouts.
  let lastUses = null;
  const query = Object.freeze({
    formula: structureFormula, functionAtUse: structureFunctionAtUse, typeNames: AIG_BLOCK_NAMES,
    blockUses(block, outgoing, visibleEdges) {
      if (lastUses?.block === block && lastUses.outgoing === outgoing && lastUses.visibleEdges === visibleEdges) return lastUses.uses;
      const realOutputs = (id) => {
        const edges = outgoing[id] || [];
        return visibleEdges ? edges.filter((edge) => visibleEdges.has(edge)) : edges;
      };
      const inside = new Set(block.edgeIds), taps = [];
      for (const id of block.nodeIds) {
        if (id === block.rootId) continue;
        for (const edgeId of realOutputs(id)) {
          if (!inside.has(edgeId)) taps.push(edgeId);
        }
      }
      const uses = { rootEdges: realOutputs(block.rootId), taps };
      lastUses = { block, outgoing, visibleEdges, uses };
      return uses;
    },
    get: (id) => byId.get(id) || null,
    list(category = "reconvergence", type = "all") { return category === "block" ? type === "all" ? data.blocks.results : types.get(type) || [] : data.reconvergence.results; },
    rootEntries: () => roots.entries(), uniqueRoots: roots.size,
    blockRelation(subject, other) {
      if (subject.category !== "block" || other.category !== "block") return;
      if (subject.rootId === other.rootId) return "same-root";
      if (other.boundaryIds.includes(subject.rootId)) return "boundary-input";
      if (other.nodeIds.includes(subject.rootId)) return "internal-member";
    },
    relatedTo(subject, category, detail = null) {
      if (!query.list(category).length) return [];
      let nodes;
      if (subject.category === "block") {
        nodes = category === "block" ? [subject.rootId] : [...subject.nodeIds,...subject.boundaryIds];
      } else if (subject.category === "reconvergence") {
        nodes = detail?.nodeIds || subject.paths.flatMap(path => path.nodeIds);
      } else {
        nodes = subject.source && subject.target ? [subject.source,subject.target] : [subject.id];
      }
      return query.related(nodes,category,subject.category ? subject.id : null);
    },
    related(nodeIds, category, excludeId = null) {
      if (category !== "block" && category !== "reconvergence") return [];
      if (!memberships.has(category)) memberships.set(category, indexMembers(query.list(category)));
      const membership = memberships.get(category);
      const ids = new Set();
      for (const nodeId of nodeIds) for (const id of membership.get(nodeId) || []) if (id !== excludeId) ids.add(id);
      return [...ids].sort().map((id) => byId.get(id));
    }
  });
  cache.set(data, query); return query;
}

// A complemented MUX flips both data literals and leaves the selector alone.
// Only the receiving edge determines which phase of the positive root is used.
export function structureFunctionAtUse(result, inverted = false) {
  const complement = Boolean(result.outputInverted) !== inverted;
  let { kind, pins } = result;
  if (complement && kind === "mux") {
    pins = { ...pins, d0: { ...pins.d0, inverted: !pins.d0.inverted }, d1: { ...pins.d1, inverted: !pins.d1.inverted } };
  } else if (complement) {
    kind = kind === "xor" ? "xnor" : "xor";
  }
  return { kind, pins };
}

export function structureFormula(result, label = (id) => id, root = false) {
  const { kind, pins } = root ? structureFunctionAtUse(result) : result;
  const pin = (key) => `${pins[key].inverted ? "¬" : ""}${label(pins[key].nodeId)}`;
  const expression = kind === "mux" ? `${pin("s")} ? ${pin("d1")} : ${pin("d0")}` : `${pin("a")} ⊕ ${pin("b")}`;
  return kind === "xnor" ? `¬(${expression})` : expression;
}
