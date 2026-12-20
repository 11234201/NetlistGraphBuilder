// Refine the partition in synchronous rounds. Each cell's old number is
// the first element of its JSON key. Sorting old numbers as strings, then
// distinguishing members only within their cell, preserves v1/v2 numbering.
export function createAigRefinement(nodes, spend) {
  const labels = Array.from({ length: nodes.length + 1 }, (_, i) => String(i));
  const byId = new Map(nodes.map(node => [node.index, node]));
  return function refine(seed, pinned, unique = nodes.length) {
    spend();
    const cells = new Map(), owner = [];
    for (const node of nodes) {
      const color = node.index === pinned ? unique : seed.get(node.index);
      if (!cells.has(color)) cells.set(color, { color, members: [] });
      const cell = cells.get(color);
      cell.members.push(node);
      owner[node.index] = cell;
    }

    function neighbors(changed) {
      const affected = new Set();
      for (const node of changed) {
        for (const edge of node.incoming) affected.add(owner[edge.source]);
        for (const edge of node.outgoing) affected.add(owner[edge.target]);
      }
      return affected;
    }
    function signature(edges, endpoint) {
      return edges.map(edge => "[" + owner[edge[endpoint]].color + "," + edge.inverted + "]").sort().join(",");
    }
    let groups = [...cells.values()];
    let affected = pinned === undefined ? groups : neighbors([byId.get(pinned)]);
    while (true) {
      const changed = [];
      for (const cell of affected) {
        if (cell.members.length < 2) continue;
        const parts = new Map();
        for (const node of cell.members) {
          const key = "[" + signature(node.incoming, "source") + "],[" + signature(node.outgoing, "target") + "]";
          if (!parts.has(key)) parts.set(key, { members: [] });
          parts.get(key).members.push(node);
        }
        if (parts.size === 1) continue;
        cell.parts = [...parts.keys()].sort().map(key => parts.get(key));
        // All members previously saw equal counts for this color. A
        // difference in the largest part implies one in its complement.
        const largest = cell.parts.reduce((a, b) => a.members.length >= b.members.length ? a : b);
        for (const part of cell.parts) if (part !== largest) {
          for (const node of part.members) changed.push(node);
        }
      }
      const next = [];
      groups.sort((a, b) => labels[a.color] < labels[b.color] ? -1 : 1);
      for (const cell of groups) {
        if (!cell.parts) {
          cell.color = next.length;
          next.push(cell);
          continue;
        }
        for (const part of cell.parts) {
          part.color = next.length;
          next.push(part);
          for (const node of part.members) owner[node.index] = part;
        }
      }
      if (!changed.length) return new Map(nodes.map(({ index }) => [index, owner[index].color]));
      groups = next;
      affected = neighbors(changed);
      // Account for the renumbering pass and only the signatures that
      // will be rebuilt. Singleton cells can never split again.
      spend(groups.length);
      for (const cell of affected) if (cell.members.length > 1) {
        for (const node of cell.members) spend(1 + node.incoming.length + node.outgoing.length);
      }
    }
  };
}
