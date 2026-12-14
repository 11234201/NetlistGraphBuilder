import assert from 'node:assert/strict';
import test from 'node:test';
import { measureLayerAlignment } from '../../src/layout/anchor_layered/layer_alignment.js';
import { segmentExtent } from '../../src/layout/anchor_layered/routing_segments.js';

test('layer widths and segment extents do not depend on the maximum argument count', () => {
  const count = 160000, margins = { left: 3, right: 2 };
  const nodes = Array.from({ length: count }, (_, id) => ({ id, width: id === count - 2 ? 21 : 12, margins, ports: [] }));
  const ids = nodes.map(node => node.id);
  const { layerWidths, offsets } = measureLayerAlignment({ nodes, edges: [], layers: [{ nodeIds: [] }, { nodeIds: ids }] });
  assert.deepEqual(layerWidths, [0, 26]);
  assert.equal(offsets.size, count);
  assert.equal(offsets.get(count - 1), 7);
  assert.equal(offsets.get(count - 2), 3);
  const extent = segmentExtent(ids, [-1]);
  assert.equal(extent.incoming, ids);
  assert.equal(extent.start, -1);
  assert.equal(extent.end, count - 1);
});

test('segment extent preserves signed zero, non-finite values and both side orders', () => {
  for (const a of [[], [0], [-0], [1, -3, 5], [Infinity], [NaN]]) {
    for (const b of [[], [-0], [0], [-2, 9], [-Infinity]]) {
      assert.deepEqual(segmentExtent(a, b), {
        incoming: a, outgoing: b, start: Math.min(...a, ...b), end: Math.max(...a, ...b)
      });
    }
  }
});
