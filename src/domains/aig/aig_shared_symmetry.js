// Prove a color-preserving automorphism before discarding a branch. A shared
// driver must move to the same image along *every* path that reaches it.
export function createSharedSymmetry(nodes, initial, sourceKeys, spend, refine) {
  const byId = new Map(nodes.map(node => [node.index, node]));
  const links = new Map();
  const groups = new Map();
  const classes = new Map(), twins = new Map();
  for (const node of nodes) {
    const adjacent = new Map();
    // Sign encodes direction. A gate has at most two input slots, so base
    // three keeps the counts of positive and inverted parallel edges distinct.
    function add(id, sign, inverted) {
      adjacent.set(id, (adjacent.get(id) || 0) + sign * (inverted ? 3 : 1));
    }
    for (const edge of node.incoming) add(edge.source, -1, edge.inverted);
    for (const edge of node.outgoing) add(edge.target, 1, edge.inverted);
    links.set(node.index, adjacent);
    const key = JSON.stringify([...adjacent].sort(([a], [b]) => a - b));
    if (!classes.has(key)) classes.set(key, []);
    const members = classes.get(key);
    members.push(node.index);
    twins.set(node.index, members);
    const color = initial.get(node.index);
    if (!groups.has(color)) groups.set(color, []);
    groups.get(color).push(node.index);
  }
  // A shared cycle and two disconnected pairs can look the same after
  // ordinary refinement. True twins must have identical multiplicities
  // under any permutation. Use this invariant only to rule out exchanges,
  // never to change the canonical branch order.
  const distinguishTwins = [...groups.values()].some(group =>
    group.some(id => twins.get(id).length !== twins.get(group[0]).length));
  // A whole initial cell of identical neighbors never splits. Its members
  // are already in raw source order, and no exchange needs to move them.
  const fixed = new Set();
  for (const [color, group] of groups) {
    if (group.every(id => twins.get(id) === twins.get(group[0]))) fixed.add(color);
  }
  function proofColors(colors) {
    if (!distinguishTwins) return colors;
    const ids = new Map();
    const split = new Map();
    for (const [id, color] of colors) {
      const key = color + ":" + twins.get(id).length;
      if (!ids.has(key)) ids.set(key, ids.size);
      split.set(id, ids.get(key));
    }
    return refine(split);
  }

  // Paired refinement is a stronger necessary condition when propagating
  // a tentative exchange starts to branch. Equal colors alone are never
  // sufficient evidence. Verify the actual permutation in both cases.
  function witness(first, second, colors) {
    const quick = search(first, second, colors);
    if (quick !== undefined) return quick;
    if (profile(first) !== profile(second)) return null;
    const left = refine(colors, first);
    const right = refine(colors, second);
    return search(first, second, colors, left, right);
  }

  // Only record moved vertices. A changed adjacency forces its other end to
  // move too. Once all obligations are met and the map is a permutation,
  // extending it by the identity preserves every edge in the graph.
  function search(first, second, colors, leftColors, rightColors) {
    const compatible = (x, y) => colors.get(x) === colors.get(y) &&
      (!leftColors || leftColors.get(x) === rightColors.get(y));
    let trials = 0;
    const to = new Map(), from = new Map();
    const trail = [];
    let forced, pending;
    function assign(a, b) {
      const left = links.get(a), right = links.get(b);
      spend(1 + left.size + right.size);
      if (left.size !== right.size) return false;
      to.set(a, b);
      from.set(b, a);
      trail.push(a);
      for (const [x, label] of left) {
        if (to.has(x)) {
          if (right.get(to.get(x)) !== label) return false;
        } else if (right.get(x) !== label) {
          const candidates = [];
          spend(right.size);
          for (const [y, edge] of right) {
            if (edge === label && !from.has(y) && compatible(x, y)) candidates.push(y);
          }
          if (!candidates.length) return false;
          if (candidates.length === 1) forced = { x, candidates, next: forced };
          else pending = { x, candidates, next: pending };
        }
      }
      for (const [y, label] of right) {
        if (from.has(y) && left.get(from.get(y)) !== label) return false;
      }
      return true;
    }

    function choices() {
      while (forced || pending) {
        const choice = forced || pending;
        if (forced) forced = forced.next;
        else pending = pending.next;
        if (to.has(choice.x)) continue;
        const { x, candidates } = choice;
        // Try the smallest support first, especially when a moved vertex
        // feeds a wide layer of gates with otherwise unchanged inputs.
        if (candidates.length > 1) {
          const same = new Map();
          for (const y of candidates) {
            const adjacent = links.get(y);
            spend(adjacent.size);
            let common = from.get(x) === y ? 1 : 0;
            for (const [z, tag] of adjacent) {
              if (!to.has(z) && !from.has(z) && links.get(x).get(z) === tag) common++;
            }
            same.set(y, common);
          }
          return { x, candidates: [...candidates].sort((a, b) => same.get(b) - same.get(a)) };
        }
        return { x, candidates };
      }
      // Close any remaining open chain, preferring its own head.
      spend(trail.length);
      for (const x of from.keys()) if (!to.has(x)) {
        const group = groups.get(initial.get(x));
        spend(group.length);
        let head = x;
        while (from.has(head)) head = from.get(head);
        const candidates = group.filter(y => !from.has(y) && compatible(x, y));
        const pos = candidates.indexOf(head);
        if (pos > 0) [candidates[0], candidates[pos]] = [head, candidates[0]];
        return { x, candidates };
      }
    }

    const stack = [{ x: first, candidates: [second], step: 0, depth: 0 }];
    while (stack.length) {
      const frame = stack.at(-1);
      while (trail.length > frame.depth) {
        const a = trail.pop();
        from.delete(to.get(a));
        to.delete(a);
      }
      forced = frame.forced;
      pending = frame.pending;
      if (frame.step === frame.candidates.length) { stack.pop(); continue; }
      const y = frame.candidates[frame.step++];
      if (from.has(y)) continue;
      if (!leftColors && ++trials - trail.length > nodes.length) return undefined;
      if (!assign(frame.x, y)) continue;
      const next = choices();
      if (!next) return to;
      stack.push({ ...next, step: 0, depth: trail.length, pending, forced });
    }
    return null;
  }

  // In a regular layer many vertices can have the same unfolded tree but
  // different shared drivers. Compare distance layers in the movable graph
  // only if the cell contains multiple orbits. Keep one scalar per vertex.
  const profiles = new Map();
  function profile(id) {
    if (profiles.has(id)) return profiles.get(id);
    const seen = new Set([id]);
    let layer = [id], value = 0;
    while (layer.length) {
      const next = [];
      let total = 0;
      for (const current of layer) {
        total += initial.get(current);
        spend(links.get(current).size + 1);
        for (const v of links.get(current).keys()) {
          if (seen.has(v) || groups.get(initial.get(v)).length === 1) continue;
          seen.add(v);
          next.push(v);
        }
      }
      value = (Math.imul(value, 31) + Math.imul(layer.length, 65537) + total) | 0;
      layer = next;
    }
    profiles.set(id, value);
    return value;
  }

  // A new branch usually fixes just one member of an orbit. Reuse the
  // other exchanges only after checking every moved vertex against the
  // new partition. Bound retained pairs by the size of the graph.
  const capacity = nodes.reduce((n, node) => n + 1 + node.incoming.length, 0);
  let previous = [];
  function representatives(cell, colors) {
    const partition = proofColors(colors);
    const parent = new Map();
    function root(x) {
      while (parent.has(x)) {
        const next = parent.get(x);
        if (parent.has(next)) parent.set(x, parent.get(next));
        x = next;
      }
      return x;
    }
    let available = capacity;
    const retained = [];
    function record(move) {
      for (const [x, y] of move) {
        const left = root(x), right = root(y);
        if (left !== right) parent.set(left, right);
      }
      if (move.size <= available) {
        retained.push(move);
        available -= move.size;
      }
    }
    for (const move of previous) {
      spend(move.size);
      const [a, b] = move.entries().next().value;
      if (root(a) === root(b)) continue;
      let valid = true;
      for (const [x, y] of move) if (partition.get(x) !== partition.get(y)) { valid = false; break; }
      if (valid) record(move);
    }
    previous = retained;
    const kept = [];
    // The legacy DFS pushes in declaration order, visiting the last member
    // first. Keep that member even when there are multiple equivalent choices.
    for (let i = cell.length - 1; i >= 0; i--) {
      const a = cell[i].index;
      const found = kept.some(({ index: b }) => {
        spend(1);
        if (root(a) === root(b)) return true;
        if (partition.get(a) !== partition.get(b)) return false;
        if (kept.length > 1 && profile(a) !== profile(b)) return false;
        // Prefer adjacent exchanges so fixing b does not invalidate all
        // other witnesses in a wide regular layer.
        const neighbor = cell[i + 1].index;
        const move = witness(a, root(neighbor) === root(b) ? neighbor : b, partition);
        if (!move) return false;
        record(move);
        return true;
      });
      if (!found) kept.push(cell[i]);
    }
    return kept.reverse();
  }

  // v2 compares source keys only after the structural code ties. Choose
  // the smallest attainable image at each position, fixing the prefix.
  function minimumOrder(order, colors) {
    let pinned = proofColors(initial);
    const ids = order.map(node => node.index);
    const positions = new Map(ids.map((id, i) => [id, i]));
    const raw = id => byId.get(id).sourceRefs[0].id;
    for (let i = 0; i < order.length; i++) {
      const x = ids[i];
      if (fixed.has(initial.get(x))) continue;
      const pool = groups.get(initial.get(x));
      spend(pool.length);
      const group = pool.filter(id => pinned.get(id) === pinned.get(x));
      if (group.length === 1) continue;
      const color = colors.get(order[i].index);
      let last = i;
      while (last + 1 < order.length && colors.get(order[last + 1].index) === color) last++;
      const larger = new Map();
      if (last > i) {
        const counts = new Map();
        for (const y of [...group].sort((a, b) => raw(a) > raw(b) ? -1 : 1)) {
          const key = twins.get(y);
          larger.set(y, counts.get(key) || 0);
          counts.set(key, larger.get(y) + 1);
        }
      }
      for (const y of group) {
        // Unresolved direct twins are sorted by raw ID at a leaf. JSON
        // escaping can reverse that order. Leave enough larger twins.
        if (i && colors.get(order[i - 1].index) === color && raw(y) < raw(ids[i - 1])) continue;
        if (last > i && larger.get(y) < last - i) continue;
        if (x === y) break;
        if (profiles.has(x) && profile(x) !== profile(y)) continue;
        const move = witness(x, y, pinned);
        if (!move) continue;
        const changes = [...move].map(([a, b]) => [positions.get(a), b]);
        for (const [pos, id] of changes) { ids[pos] = id; positions.set(id, pos); }
        break;
      }
      pinned = refine(pinned, ids[i]);
    }
    return ids.map(id => byId.get(id));
  }

  if (sourceKeys) for (const group of groups.values()) {
    group.sort((a, b) => sourceKeys.get(a) < sourceKeys.get(b) ? -1 : 1);
  }
  return { representatives, minimumOrder };
}
