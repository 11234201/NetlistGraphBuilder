// Single-use ANDs form a forest. Keep all shared drivers and every other
// vertex fixed. Two subtrees can be exchanged only if their external drivers,
// edge polarities, internal shapes and attachment contexts all agree.
export function createAigTreeSymmetry(topological, sourceKeys, spend) {
  const trees = topological.filter(node => node.kind === "and" && node.outgoing.length <= 1);
  const ids = new Set(trees.map(node => node.index));
  const parent = new Map();
  for (const { index, outgoing: [edge] } of trees) {
    if (edge && ids.has(edge.target)) parent.set(index, edge.target);
  }

  function partition(colors) {
    spend(trees.length * 2);
    const signatures = new Map(), shape = new Map(), orbit = new Map();
    function intern(key) {
      if (!signatures.has(key)) signatures.set(key, signatures.size);
      return signatures.get(key);
    }
    // Bottom up, a movable child contributes its shape. A shared child
    // contributes its exact identity, never just its current color.
    for (const node of trees) {
      const inputs = node.incoming.map(({ source, inverted }) =>
        (ids.has(source) ? "t" + shape.get(source) : "v" + source) + ":" + Number(inverted)).sort();
      shape.set(node.index, intern(JSON.stringify([colors?.get(node.index), inputs])));
    }
    // Top down, a matching shape is interchangeable only within equivalent
    // parents and on the same phase. Disconnected trees share a virtual root.
    for (let i = trees.length - 1; i >= 0; i--) {
      const { index, outgoing: [edge] } = trees[i];
      const context = !edge ? "sink" : parent.has(index) ? "t" + orbit.get(edge.target) : "v" + edge.target;
      orbit.set(index, intern(JSON.stringify([context, edge?.inverted, shape.get(index)])));
    }
    return orbit;
  }

  const orbit = partition();
  const groups = new Map();
  for (const node of trees) {
    const key = orbit.get(node.index);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(node);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => sourceKeys.get(a.index) < sourceKeys.get(b.index) ? -1 : 1);
    // v2 orders unresolved direct twins by the first raw name. When escaping
    // changes that order, retain the original exhaustive tie handling.
    for (let i = 1; i < group.length; i++) {
      if (group[i - 1].sourceRefs[0].id >= group[i].sourceRefs[0].id) return null;
    }
  }

  function representatives(cell, colors) {
    const current = partition(colors), seen = new Set();
    return cell.filter(({ index }) => {
      if (!current.has(index)) return true;
      const key = current.get(index);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  // Structure determines the code first. Then recover the smallest source
  // order across the omitted permutations. Choosing a subtree image fixes
  // the path to its root, leaving equal, unassigned siblings interchangeable.
  function minimumOrder(order) {
    const assigned = new Map(), used = new Set();
    function compatible(left, right) {
      while (left !== undefined) {
        spend(1);
        if (assigned.has(left)) return assigned.get(left) === right;
        if (used.has(right)) return false;
        left = parent.get(left);
        right = parent.get(right);
      }
      return true;
    }
    const byId = new Map(trees.map(node => [node.index, node]));
    return order.map(node => {
      if (!ids.has(node.index)) return node;
      let left = node.index;
      if (!assigned.has(left)) {
        const candidates = groups.get(orbit.get(left));
        let right = candidates.find(candidate => compatible(left, candidate.index)).index;
        while (left !== undefined && !assigned.has(left)) {
          assigned.set(left, right);
          used.add(right);
          left = parent.get(left);
          right = parent.get(right);
        }
      }
      return byId.get(assigned.get(node.index));
    });
  }
  return { representatives, minimumOrder };
}
