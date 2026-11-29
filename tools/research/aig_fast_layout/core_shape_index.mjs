// Immutable BVH of actual measured shape bounds. Query work is charged by
// visited tree nodes, independent of empty canvas area and curve length.
export function createShapeIndex(nodes, tick) {
  const boxOf = node => {
    const boxes = node.shapes.map(shape => {
      tick();
      if (shape.type === 'ellipse') return { x0: shape.cx - shape.rx, x1: shape.cx + shape.rx,
        y0: shape.cy - shape.ry, y1: shape.cy + shape.ry };
      return { x0: Math.min(...shape.points.map(p => p.x)), x1: Math.max(...shape.points.map(p => p.x)),
        y0: Math.min(...shape.points.map(p => p.y)), y1: Math.max(...shape.points.map(p => p.y)) };
    });
    return union(boxes);
  };
  const entries = nodes.map(node => ({ node, box: boxOf(node) }));
  function build(items) {
    tick(items.length + 1);
    if (!items.length) return null;
    const box = union(items.map(item => item.box));
    if (items.length <= 8) return { box, items };
    const axis = box.x1 - box.x0 >= box.y1 - box.y0 ? 'x' : 'y';
    items.sort((a, b) => { tick(); return (a.box[`${axis}0`] + a.box[`${axis}1`]) -
      (b.box[`${axis}0`] + b.box[`${axis}1`]) || (a.node.id < b.node.id ? -1 : a.node.id > b.node.id ? 1 : 0); });
    const middle = items.length >>> 1;
    return { box, left: build(items.slice(0, middle)), right: build(items.slice(middle)) };
  }
  const root = build(entries);
  return function query(box, charge = tick) {
    const found = [], pending = root ? [root] : [];
    while (pending.length) {
      charge(); const branch = pending.pop();
      if (!intersects(box, branch.box)) continue;
      if (branch.items) for (const item of branch.items) {
        charge(); if (intersects(box, item.box)) found.push(item.node);
      } else pending.push(branch.right, branch.left);
    }
    return found;
  };
}
const intersects = (a, b) => a.x0 <= b.x1 && a.x1 >= b.x0 && a.y0 <= b.y1 && a.y1 >= b.y0;
function union(boxes) {
  const result = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  for (const box of boxes) {
    result.x0 = Math.min(result.x0, box.x0); result.x1 = Math.max(result.x1, box.x1);
    result.y0 = Math.min(result.y0, box.y0); result.y1 = Math.max(result.y1, box.y1);
  }
  return result;
}
