import test from 'node:test';
import assert from 'node:assert/strict';
import { createShapeIndex } from '../../tools/research/aig_fast_layout/core_shape_index.mjs';
test('shape BVH agrees with independent exhaustive boxes, ignores empty area, and preserves original errors', () => {
  const nodes = Array.from({ length: 200 }, (_, i) => ({ id: String(i), shapes: [
    { type: 'ellipse', cx: (i * 73) % 997, cy: (i * 193) % 991, rx: 3, ry: 6 }] }));
  const before = JSON.stringify(nodes), query = createShapeIndex(nodes, () => {});
  for (let i = 0; i < 100; i++) {
    const box = { x0: i * 9, x1: i * 9 + 60, y0: i * 7, y1: i * 7 + 90 };
    const expected = nodes.filter(n => { const s = n.shapes[0]; return s.cx + 3 >= box.x0 && s.cx - 3 <= box.x1 &&
      s.cy + 6 >= box.y0 && s.cy - 6 <= box.y1; }).map(n => n.id).sort();
    assert.deepEqual(query(box).map(n => n.id).sort(), expected);
  }
  let visits = 0; assert.deepEqual(query({ x0: 1e9, x1: 2e9, y0: 1e9, y1: 2e9 }, () => visits++), []);
  assert.equal(visits, 1); assert.equal(JSON.stringify(nodes), before);
  const original = new Error('index query failure');
  assert.throws(() => query({ x0: 0, x1: 1, y0: 0, y1: 1 }, () => { throw original; }), error => error === original);
});
