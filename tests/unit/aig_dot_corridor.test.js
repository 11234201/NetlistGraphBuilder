import test from 'node:test';
import assert from 'node:assert/strict';
import { createDotCorridorGate as createGate, DOT_CORRIDOR_DEFAULTS } from '../../tools/research/aig_fast_layout/core_dot_corridor.mjs';
import { createPortalGate } from '../../tools/research/aig_fast_layout/core_portals.mjs';
import { clipDotSplineEndpoints } from '../../tools/research/aig_fast_layout/core_dot_endpoint_clipping.mjs';
import { normalizeOptions } from '../../tools/research/aig_fast_layout/core_graph.mjs';

const p = (x, y) => ({ x, y });
// Preserve the earlier fixed-anchor certificate regressions as an explicit
// ablation. Center-fan shape attachments have separate measured-shape tests.
const createDotCorridorGate = (g, v, o = {}, tick) => createGate(g, v, { dotCorridorEndpointPolicy: 'serialized', ...o }, tick);
const straight = (a, b) => ({ start: a, first: a, second: b, end: b });
const lines = points => points.slice(1).map((b, i) => straight(points[i], b));
const freeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
function fixture({ exactRegression = false, zeroHeight = false } = {}) {
  const source = exactRegression ? p(153, 6789.9599999999955) : p(100, 200);
  const rowY = exactRegression ? 6700.479999999996 : 100;
  const targetY = exactRegression ? 3378.12 : 20;
  const xs = exactRegression ? [2105, 2156] : [200, 250];
  const sourceHeight = exactRegression ? 48.96 : 20, targetHeight = exactRegression ? 36 : 20;
  const rowHeights = [sourceHeight, zeroHeight ? 0 : targetHeight, targetHeight];
  const nodes = [{ id: 'source', rank: 0, ...source, width: exactRegression ? 65.34 : 40, dummy: false },
    ...xs.map((x, i) => ({ id: `target${i}`, rank: 2, x, y: targetY, width: 30, dummy: false })),
    ...xs.map((x, i) => ({ id: `dummy${i}`, rank: 1, x, y: rowY, width: 10, dummy: true }))];
  const logicalEdges = xs.map((_x, i) => ({ original: { id: `edge${i}`, source: 'source', target: `target${i}`, slot: 0 },
    source: 0, target: i + 1, chain: [0, i + 3, i + 1] }));
  const starts = exactRegression ? [p(153.182, 6765.6835), p(153.5459, 6766.0925)] : [p(99.5, 190.1), p(100.5, 190.5)];
  const tips = xs.map(x => p(x, targetY + 5));
  const edges = logicalEdges.map((logical, i) => ({ id: logical.original.id, source: 'source', target: `target${i}`,
    paths: [`M${starts[i].x},${starts[i].y} C${starts[i].x},${starts[i].y} ${tips[i].x},${tips[i].y} ${tips[i].x},${tips[i].y}`],
    arrows: [{ type: 'polygon', points: [tips[i], p(tips[i].x - 2, tips[i].y + 6), p(tips[i].x + 2, tips[i].y + 6)] }] }));
  return { graph: { nodes, logicalEdges, layers: [[0], [3, 4], [1, 2]], rowHeights },
    geometry: { bounds: { width: exactRegression ? 3000 : 400, height: exactRegression ? 7000 : 230 }, nodes: [], edges }, starts, tips };
}

function crowdedFanFixture(offsets, incoming = false) {
  const centerRank = incoming ? 1 : 0, otherRank = 1 - centerRank;
  const nodes = [0, -40, 40].map((dx, i) => ({ id: ['center', 'left', 'right'][i],
    rank: centerRank, x: 2000 + dx, y: incoming ? 100 : 200, width: 10, dummy: false }));
  nodes.push(...offsets.map((dx, i) => ({ id: `other${i}`, rank: otherRank,
    x: 2000 + dx, y: incoming ? 200 : 100, width: 10, dummy: false })));
  const logicalEdges = offsets.map((_dx, i) => {
    const source = incoming ? i + 3 : 0, target = incoming ? 0 : i + 3;
    return { original: { id: `edge${i}`, source: nodes[source].id, target: nodes[target].id, slot: 0 },
      source, target, chain: [source, target] };
  });
  const layers = []; layers[centerRank] = [1, 0, 2]; layers[otherRank] = offsets.map((_dx, i) => i + 3);
  return { graph: { nodes, logicalEdges, layers, rowHeights: [20, 20] },
    geometry: { bounds: { width: 5000, height: 230 },
      nodes: nodes.map(n => ({ id: n.id, center: p(n.x, n.y),
        shapes: [{ type: 'ellipse', cx: n.x, cy: n.y, rx: 5, ry: 5 }] })),
      edges: logicalEdges.map(({ original }) => ({ ...original, paths: [], arrows: [] })) } };
}

test('complete corridor produces a certified seed without any old-route success and preserves exact serialized anchors', () => {
  const f = fixture(), before = JSON.stringify(f); freeze(f);
  const gate = createDotCorridorGate(f.graph, f.geometry);
  for (let i = 0; i < 2; i++) {
    const seed = gate.prepareEdge(f.graph.logicalEdges[i]); assert.ok(seed, JSON.stringify(gate.stats));
    assert.deepEqual(seed.points[0], f.starts[i]); assert.deepEqual(seed.points.at(-1), f.tips[i]);
    assert.ok(seed.corridor.gates.some(g => g.kind === 'source-exit'));
    assert.ok(seed.corridor.gates.some(g => g.kind === 'target-entry'));
    assert.equal(seed.corridor.polygon.length, seed.corridor.gates.length * 2);
    assert.ok(gate.acceptCubicPath(f.graph.logicalEdges[i], lines(seed.points)), JSON.stringify(gate.stats));
    assert.ok(Object.isFrozen(seed.corridor) && Object.isFrozen(seed.corridor.gates[0]));
  }
  assert.equal(gate.stats.dotCorridorPrepared, 2); assert.equal(JSON.stringify(f), before);
});

test('center fans accept two same-side shape anchors while separating their complete exit wedges', () => {
  const f = fixture();
  f.geometry.nodes = f.graph.nodes.filter(n => !n.dummy).map(n => ({ id: n.id, center: p(n.x, n.y),
    shapes: [{ type: 'ellipse', cx: n.x, cy: n.y, rx: 5, ry: 5 }] }));
  const gate = createGate(f.graph, f.geometry, {dotCorridorEndpointPolicy:'center-fan'}), a = f.graph.logicalEdges[0], b = f.graph.logicalEdges[1];
  const first = gate.prepareEdge(a), second = gate.prepareEdge(b);
  assert.ok(first && second, JSON.stringify(gate.stats));
  assert.ok(first.anchors.start.x > 100 && second.anchors.start.x > 100);
  assert.ok(first.anchors.start.x < second.anchors.start.x);
  assert.ok(gate.acceptCubicPath(a, lines(first.points)));
  assert.ok(gate.acceptCubicPath(b, lines(second.points)));
  assert.equal(gate.prepareEdge(a, second.anchors), null, 'a sibling fan anchor cannot be borrowed');
  const copy = structuredClone(f); copy.graph.logicalEdges.reverse(); copy.geometry.edges.reverse(); copy.geometry.nodes.reverse();
  const reordered = createGate(copy.graph, copy.geometry, {dotCorridorEndpointPolicy:'center-fan'});
  assert.deepEqual(reordered.prepareEdge(copy.graph.logicalEdges.find(e => e.original.id === a.original.id)), first);
});

test('compressed endpoint fans preserve left, right and center rays without translating the fan', () => {
  for (const incoming of [false, true]) for (const offsets of [[100, 1000], [-1000, -100], [-800, -100, 0, 100, 2000]]) {
    const f = crowdedFanFixture(offsets, incoming), before = JSON.stringify(f); freeze(f);
    const gate = createGate(f.graph, f.geometry, { dotCorridorEndpointPolicy: 'center-fan' });
    const seeds = f.graph.logicalEdges.map(e => gate.prepareEdge(e));
    assert.ok(seeds.every(Boolean), JSON.stringify(gate.stats));
    const anchors = seeds.map(s => s.anchors[incoming ? 'tip' : 'start']);
    const center = f.graph.nodes[0], exitY = incoming ? 110 : 189.99895;
    const raw = offsets.map(dx => dx * Math.abs((exitY - center.y) / 100));
    const scale = 19.998 / Math.max(...raw.map(Math.abs));
    for (let i = 0; i < offsets.length; i++) {
      assert.equal(Math.sign(anchors[i].x - center.x), Math.sign(offsets[i]), 'an attachment must retain its proper-neighbor direction');
      const projection = (anchors[i].x - center.x) * (exitY - center.y) / (anchors[i].y - center.y);
      assert.ok(Math.abs(projection - raw[i] * scale) < 1e-8);
      if (i) assert.ok(anchors[i - 1].x < anchors[i].x, 'strict sibling order survives compression');
    }
    assert.equal(JSON.stringify(f), before);
    const copy = structuredClone(f), n = copy.graph.nodes.length, remap = index => n - 1 - index;
    copy.graph.nodes.reverse(); copy.graph.layers = copy.graph.layers.map(layer => layer.map(remap));
    copy.graph.logicalEdges.reverse(); copy.geometry.edges.reverse(); copy.geometry.nodes.reverse();
    for (const e of copy.graph.logicalEdges) { e.source = remap(e.source); e.target = remap(e.target); e.chain = e.chain.map(remap); }
    const other = createGate(copy.graph, copy.geometry, { dotCorridorEndpointPolicy: 'center-fan' });
    for (let i = 0; i < seeds.length; i++) {
      const logical = copy.graph.logicalEdges.find(e => e.original.id === `edge${i}`);
      assert.deepEqual(other.prepareEdge(logical), seeds[i]);
    }
  }
});

test('center clipping keeps a legal same-side direct ray inside the compressed exit window', () => {
  const f = crowdedFanFixture([100, 1000]), gate = createGate(f.graph, f.geometry);
  const logical = f.graph.logicalEdges[0], source = f.graph.nodes[0], target = f.graph.nodes[3];
  const distance = Math.hypot(target.x - source.x, target.y - source.y);
  const dx = (target.x - source.x) / distance, dy = (target.y - source.y) / distance;
  const start = p(source.x + dx * 5.001, source.y + dy * 5.001), tip = p(target.x - dx * 5, target.y - dy * 5);
  assert.ok(gate.prepareEdge(logical, { start, tip }), JSON.stringify(gate.stats));
  assert.ok(gate.acceptLine(logical, start, tip));
});

test('center clipping preserves a vertical direct ray beside a distant same-rank fan-in source', () => {
  const f = crowdedFanFixture([-1000, 0], true), gate = createGate(f.graph, f.geometry);
  const logical = f.graph.logicalEdges[1], source = f.graph.nodes[logical.source], target = f.graph.nodes[logical.target];
  assert.equal(source.x, target.x);
  const start = p(source.x, source.y - 5.001), tip = p(target.x, target.y + 5);
  // The distant left ray compresses at the shared target. Its center-aligned
  // sibling must retain the vertical entry, including the final shape clip.
  const seed = gate.prepareEdge(logical, { start, tip });
  assert.ok(seed, JSON.stringify(gate.stats));
  assert.ok(gate.acceptLine(logical, start, tip));
  const entry = seed.corridor.gates.find(g => g.kind === 'target-entry');
  assert.ok(entry.left < target.x && target.x < entry.right);
  assert.equal(gate.stats.dotCorridorRejectedAnchor, 0);
});

test('an endpoint without positive center-side capacity rejects with bounded fan diagnostics', () => {
  const f = crowdedFanFixture([100, 1000]), gate = createGate(f.graph, f.geometry, { dotCorridorInset: 20 });
  for (const logical of f.graph.logicalEdges) {
    assert.equal(gate.prepareEdge(logical), null);
    assert.equal(gate.acceptLine(logical, p(2000, 200), p(2100, 100)), false);
  }
  assert.equal(gate.stats.dotCorridorRejectedAnchor, 2);
  assert.equal(gate.stats.dotCorridorAnchorRejectReasons['fan-order'], 2);
  assert.deepEqual(gate.stats.dotCorridorFallbackExamples, [
    { edgeId: 'edge0', reason: 'dotCorridorRejectedAnchor' }, { edgeId: 'edge1', reason: 'dotCorridorRejectedAnchor' }
  ]);
});

test('dot-box keeps full-width half boxes for natural left/right center fits and exact shape-clip rebindings', () => {
  for (const incoming of [false, true]) for (const sign of [-1, 1]) {
    const offsets = sign > 0 ? [100, 1000] : [-1000, -100], selected = sign > 0 ? 0 : 1;
    const f = crowdedFanFixture(offsets, incoming), before = JSON.stringify(f); freeze(f);
    const gate = createGate(f.graph, f.geometry, { dotCorridorEndpointPolicy: 'dot-box' });
    const logical = f.graph.logicalEdges[selected], seed = gate.prepareEdge(logical);
    assert.ok(seed, JSON.stringify(gate.stats)); assert.equal(seed.endpointClip, true);
    assert.deepEqual(seed.startTangent, p(0, 0)); assert.deepEqual(seed.endTangent, p(0, 0));
    const source = f.graph.nodes[logical.source], target = f.graph.nodes[logical.target];
    const centerGate = seed.corridor.gates[incoming ? seed.corridor.gates.length - 1 : 0];
    const rowGate = seed.corridor.gates.find(g => g.kind === (incoming ? 'target-entry' : 'source-exit'));
    assert.equal(centerGate.left, rowGate.left); assert.equal(centerGate.right, rowGate.right);
    assert.equal(centerGate.left, 1978.001); assert.equal(centerGate.right, 2021.999);
    assert.ok(gate.acceptLine(logical, seed.anchors.start, seed.anchors.tip), 'the legal uncompressed direct ray remains available');
    const curve = incoming
      ? { start: p(source.x, source.y), first: p(source.x - sign * 10, source.y - 15), second: p(target.x + sign * 15, target.y), end: p(target.x, target.y) }
      : { start: p(source.x, source.y), first: p(source.x + sign * 15, source.y), second: p(target.x - sign * 10, target.y + 15), end: p(target.x, target.y) };
    assert.ok(gate.acceptCubicPath(logical, [curve]), JSON.stringify(gate.stats));
    const sourceShape = f.geometry.nodes.find(n => n.id === source.id).shapes[0];
    const targetShape = f.geometry.nodes.find(n => n.id === target.id).shapes[0];
    const clipped = clipDotSplineEndpoints([curve], sourceShape, targetShape, .001, () => {});
    assert.ok(clipped);
    const attachment = incoming ? clipped.at(-1).end : clipped[0].start, center = f.graph.nodes[0];
    assert.equal(Math.sign(attachment.x - center.x), sign);
    assert.ok(Math.abs(attachment.x - center.x) > Math.abs(attachment.y - center.y), 'the unconstrained curve reaches the natural side of the shape');
    const rebound = gate.prepareEdge(logical, { start: clipped[0].start, tip: clipped.at(-1).end });
    assert.ok(rebound, JSON.stringify(gate.stats)); assert.equal(rebound.endpointClip, false);
    const reboundCenter = rebound.corridor.gates[incoming ? rebound.corridor.gates.length - 1 : 0];
    assert.equal(reboundCenter.left, centerGate.left); assert.equal(reboundCenter.right, centerGate.right);
    assert.ok(gate.acceptCubicPath(logical, clipped), JSON.stringify(gate.stats));
    assert.equal(JSON.stringify(f), before);
  }
});

function endpointNeighborFixture(incoming = false) {
  const nodes = [
    ['center', 1, 200, 200], ['left', 1, 100, 200], ['right', 1, 400, 200],
    ['crossingTarget', 2, 300, 100], ['straightTarget', 2, 100, 100], ['neighborTarget', 2, 250, 100],
    ['neighborSource', 0, 240, 300], ['neighborDummy', 1, 240, 200]
  ].map(([id, rank, x, y], index) => ({ id, rank, x, y, width: 10, dummy: index === 7 }));
  const logicalEdges = [[0, 3], [0, 4], [6, 7, 5]].map((chain, i) => ({
    source: chain[0], target: chain.at(-1), chain,
    original: { id: `edge${i}`, source: nodes[chain[0]].id, target: nodes[chain.at(-1)].id, slot: 0 }
  }));
  const layers = [[6], [1, 0, 7, 2], [4, 5, 3]];
  if (incoming) {
    layers.reverse();
    for (const node of nodes) { node.rank = 2 - node.rank; node.y = 400 - node.y; }
    for (const edge of logicalEdges) {
      [edge.source, edge.target] = [edge.target, edge.source]; edge.chain.reverse();
      [edge.original.source, edge.original.target] = [edge.original.target, edge.original.source];
    }
  }
  return { graph: { nodes, logicalEdges, layers, rowHeights: [20, 20, 20] },
    geometry: { bounds: { width: 500, height: 330 }, nodes: [],
      edges: logicalEdges.map(({ original }) => ({ ...original, paths: [], arrows: [] })) } };
}

test('dot-box scans real endpoint neighbors per edge with a fixed cap and preserves array permutation', () => {
  for (const incoming of [false, true]) {
  const f = endpointNeighborFixture(incoming), before = JSON.stringify(f); freeze(f);
  const options = { dotCorridorEndpointPolicy: 'dot-box', nodeSpacing: 25.2 };
  const gate = createGate(f.graph, f.geometry, options), seeds = f.graph.logicalEdges.map(e => gate.prepareEdge(e));
  assert.ok(seeds.every(Boolean), JSON.stringify(gate.stats));
  const endpoint = seed => seed.corridor.gates[incoming ? seed.corridor.gates.length - 1 : 0];
  assert.equal(endpoint(seeds[0]).right, 381.999, 'only the edge whose adjacent rank exchanges order skips the dummy');
  assert.equal(endpoint(seeds[1]).right, 228.999, 'the sibling keeps the nearer virtual neighbor');
  assert.equal(gate.stats.dotCorridorEndpointBoxes, 6);
  assert.equal(gate.stats.dotCorridorEndpointSkippedNeighbors, 1);
  assert.ok(gate.stats.dotCorridorEndpointNeighborScans <= 6 * 2 * DOT_CORRIDOR_DEFAULTS.dotCorridorNeighborScan);
  const capped = createGate(f.graph, f.geometry, { ...options, dotCorridorNeighborScan: 1 });
  assert.equal(endpoint(capped.prepareEdge(f.graph.logicalEdges[0])).right, 228.999);
  assert.equal(capped.stats.dotCorridorEndpointNeighborScanCapped, 1);
  assert.equal(capped.stats.dotCorridorEndpointSkippedNeighbors, 0);
  const copy = structuredClone(f), remap = index => copy.graph.nodes.length - 1 - index;
  copy.graph.nodes.reverse(); copy.graph.layers = copy.graph.layers.map(layer => layer.map(remap));
  copy.graph.logicalEdges.reverse(); copy.geometry.edges.reverse(); copy.geometry.nodes.reverse();
  for (const e of copy.graph.logicalEdges) { e.source = remap(e.source); e.target = remap(e.target); e.chain = e.chain.map(remap); }
  const reordered = createGate(copy.graph, copy.geometry, options);
  for (let i = 0; i < seeds.length; i++) assert.deepEqual(reordered.prepareEdge(copy.graph.logicalEdges.find(e => e.original.id === `edge${i}`)), seeds[i]);
  assert.equal(JSON.stringify(f), before);
  }
});

test('dot-box rejects impossible boxes, wrong half attachments, and quota exhaustion with scoped diagnostics', () => {
  const f = crowdedFanFixture([100, 1000]), logical = f.graph.logicalEdges[0];
  const invalidBox = createGate(f.graph, f.geometry, { dotCorridorEndpointPolicy: 'dot-box', dotCorridorInset: 22 });
  assert.equal(invalidBox.prepareEdge(logical), null);
  assert.equal(invalidBox.stats.dotCorridorAnchorRejectReasons['endpoint-box'], 1);
  const gate = createGate(f.graph, f.geometry, { dotCorridorEndpointPolicy: 'dot-box' });
  assert.ok(gate.prepareEdge(logical));
  assert.equal(gate.prepareEdge(logical, { start: p(2000, 201), tip: p(2100, 105) }), null);
  assert.equal(gate.stats.dotCorridorAnchorRejectReasons['source-half-box'], 1);
  assert.equal(gate.acceptLine(logical, p(2000, 200), p(2100, 100)), false, 'rejected rebindings cannot leave a stale certificate');
  assert.equal(gate.prepareEdge(logical, { start: p(2000, 195), tip: p(2100, 99) }), null);
  assert.equal(gate.stats.dotCorridorAnchorRejectReasons['target-half-box'], 1);
  const limited = createGate(f.graph, f.geometry, { dotCorridorEndpointPolicy: 'dot-box', maxDotCorridorRouteWork: 0 });
  assert.equal(limited.prepareEdge(logical), null); assert.equal(limited.stats.dotCorridorRouteBudgetFallback, 1);
  const sentinel = new Error('dot-box owner budget', { cause: new Error('original cause') });
  assert.throws(() => createGate(f.graph, f.geometry, { dotCorridorEndpointPolicy: 'dot-box' }, () => { throw sentinel; }), e => e === sentinel && e.cause.message === 'original cause');
  assert.ok(gate.stats.dotCorridorFallbackExamples.every(e => e.edgeId === logical.original.id));
});

test('dot-box is opt-in and the previous default remains the deterministic center-clip policy', () => {
  assert.equal(normalizeOptions({ dotCorridorEndpointPolicy: 'dot-box' }).dotCorridorEndpointPolicy, 'dot-box');
  assert.equal(normalizeOptions({}).dotCorridorEndpointPolicy, 'center-clip');
  assert.equal(DOT_CORRIDOR_DEFAULTS.dotCorridorEndpointPolicy, 'center-clip');
  const f = crowdedFanFixture([100, 1000]), implicit = createGate(f.graph, f.geometry);
  const explicit = createGate(f.graph, f.geometry, { dotCorridorEndpointPolicy: 'center-clip' });
  for (const edge of f.graph.logicalEdges) assert.deepEqual(implicit.prepareEdge(edge), explicit.prepareEdge(edge));
  assert.deepEqual(implicit.stats, explicit.stats);
});

test('center-fit rebind clips the original corridor interval and retains its spent route quota', () => {
  for (const dotCorridorEndpointPolicy of ['center-clip', 'dot-box']) {
    const f = crowdedFanFixture([0]);
    for (const node of f.geometry.nodes) { node.shapes[0].rx = 10; node.shapes[0].ry = 10; }
    const logical = f.graph.logicalEdges[0], gate = createGate(f.graph, f.geometry, { dotCorridorEndpointPolicy });
    const seed = gate.prepareEdge(logical), curves = [straight(seed.anchors.start, seed.anchors.tip)];
    const clipped = clipDotSplineEndpoints(curves, f.geometry.nodes[0].shapes[0], f.geometry.nodes[3].shapes[0], .001, () => {});
    assert.ok(clipped);
    const anchors = { start: clipped[0].start, tip: clipped.at(-1).end };
    assert.ok(anchors.tip.y >= 110, 'the exterior clipping bracket stays outside the exact target boundary');
    const rebound = gate.prepareEdge(logical, anchors);
    assert.ok(rebound, JSON.stringify(gate.stats));
    assert.ok(gate.acceptCubicPath(logical, clipped), JSON.stringify(gate.stats));
    const retained = seed.corridor.gates.filter(g => g.y < anchors.start.y && g.y > anchors.tip.y);
    assert.deepEqual(rebound.corridor.gates.slice(1, -1), retained, 'the surviving walls are unchanged');
    const spent = createGate(f.graph, f.geometry, { dotCorridorEndpointPolicy });
    assert.ok(spent.prepareEdge(logical)); const prepareWork = spent.stats.dotCorridorSearchWork;
    const limited = createGate(f.graph, f.geometry, { dotCorridorEndpointPolicy, maxDotCorridorRouteWork: prepareWork });
    assert.ok(limited.prepareEdge(logical));
    assert.equal(limited.prepareEdge(logical, anchors), null, 'clipping must not reset the per-route work quota');
    assert.equal(limited.stats.dotCorridorRouteBudgetFallback, 1);
    assert.equal(limited.acceptCubicPath(logical, clipped), false);
  }
});

test('source boxes skip only dummy neighbors whose two-rank path order crosses and preserve immutable input', () => {
  const f=fixture();
  // Two distinct virtual chains exchange their order at the real target row.
  f.graph.nodes[1].x=250;f.graph.nodes[2].x=200;f.graph.layers[2]=[2,1];
  f.geometry.edges[0].arrows[0].points[0].x=250;f.geometry.edges[1].arrows[0].points[0].x=200;
  const before=JSON.stringify(f);freeze(f);
  const options={dotCorridorCellPolicy:'source-box',nodeSpacing:25.2};
  const gate=createDotCorridorGate(f.graph,f.geometry,options),a=gate.prepareEdge(f.graph.logicalEdges[0]);
  assert.ok(a);assert.equal(gate.stats.dotCorridorSkippedNeighbors,2);
  const rank=a.corridor.gates.find(g=>g.kind==='rank');
  assert.ok(rank.right>399,'The intended-crossing dummy is skipped');
  const original=createDotCorridorGate(f.graph,f.geometry),old=original.prepareEdge(f.graph.logicalEdges[0]);
  assert.ok(old.corridor.gates.find(g=>g.kind==='rank').right<226);
  assert.equal(JSON.stringify(f),before);
  const reordered=structuredClone(f);reordered.graph.logicalEdges.reverse();reordered.geometry.edges.reverse();
  const other=createDotCorridorGate(reordered.graph,reordered.geometry,options);
  assert.deepEqual(other.prepareEdge(reordered.graph.logicalEdges.find(e=>e.original.id==='edge0')),a);
  const capped=createDotCorridorGate(f.graph,f.geometry,{...options,dotCorridorNeighborScan:1});
  assert.equal(capped.stats.dotCorridorNeighborScanCapped,2);assert.equal(capped.stats.dotCorridorSkippedNeighbors,0);
  const corrupt=structuredClone(f);corrupt.graph.logicalEdges.push(corrupt.graph.logicalEdges[0]);
  assert.throws(()=>createDotCorridorGate(corrupt.graph,corrupt.geometry,options),e=>e.code==='AIG_FAST_DOT_CORRIDOR_INPUT');
  const cause=new Error('neighbor cause'),error=new Error('owner budget',{cause});
  let ticks=0;
  assert.throws(()=>createDotCorridorGate(f.graph,f.geometry,options,()=>{if(++ticks===15)throw error;}),e=>e===error&&e.cause===cause);
});

test('the confirmed chain first-gap cubic passes rank planes but fails the complete fan-out corridor', () => {
  const f = fixture({ exactRegression: true }), logical = f.graph.logicalEdges[0];
  // First actual C of E2 chain--abc n123:1; no fixture-name check exists in code.
  // It crossed its sibling twice BEFORE the first intermediate rank plane.
  const bad = { start: p(153.182, 6765.6835), first: p(153.182, 6765.6835),
    second: p(2063.5980807716687, 6757.133064232937), end: p(2101.5010000000307, 6718.479999999996) };
  const old = createPortalGate(f.graph, { portalPolicy: 'rank-plane' }, () => {});
  assert.equal(old.acceptCubic(logical, bad.start, bad.first, bad.second, bad.end), true);
  const complete = createDotCorridorGate(f.graph, f.geometry);
  assert.ok(complete.prepareEdge(logical));
  assert.equal(complete.acceptCubic(logical, bad.start, bad.first, bad.second, bad.end), false);
  assert.ok(complete.stats.dotCorridorProofRejects > 0);
});

test('shared fan-out windows remain disjoint throughout the source gap, not just at endpoint ranks', () => {
  const f = fixture(), gate = createDotCorridorGate(f.graph, f.geometry, { dotCorridorCornerReserve: 0 });
  const a = gate.prepareEdge(f.graph.logicalEdges[0]), b = gate.prepareEdge(f.graph.logicalEdges[1]); assert.ok(a && b);
  const wallAt = (gates, y, key) => {
    const i = gates.findIndex((g, i) => i + 1 < gates.length && g.y >= y && gates[i + 1].y <= y);
    assert.ok(i >= 0); const first = gates[i], last = gates[i + 1], t = (first.y - y) / (first.y - last.y);
    return first[key] * (1 - t) + last[key] * t;
  };
  // Both walls are linear over this whole interval. Their values at both ends
  // certify separation everywhere; the midpoint check is an independent aid.
  for (const y of [190, 150, 110]) assert.ok(wallAt(a.corridor.gates, y, 'right') < wallAt(b.corridor.gates, y, 'left'));
});

test('legal direct lines and free endpoint curves need no compulsory vertical stem', () => {
  const f = fixture(), gate = createDotCorridorGate(f.graph, f.geometry), logical = f.graph.logicalEdges[0];
  assert.ok(gate.prepareEdge(logical));
  assert.equal(gate.acceptLine(logical, f.starts[0], f.tips[0]), true);
  const a = f.starts[0], b = f.tips[0];
  const c = { start: a, first: p(110, 160), second: p(175, 50), end: b };
  assert.notEqual(c.first.x, a.x);
  assert.equal(gate.acceptCubicPath(logical, [c]), true);
  c.first.x = 10000;
  assert.equal(gate.acceptCubicPath(logical, [c]), false, 'mutable controls must never reuse a stale certificate');
});

test('one shared source exit includes fresh center-ray clearance below the serialized distributed attachment', () => {
  const f = fixture(); f.graph.logicalEdges.pop(); f.geometry.edges.pop();
  const logical = f.graph.logicalEdges[0], gate = createDotCorridorGate(f.graph, f.geometry, { endpointClearance: .001 });
  const start = p(100, 189.999), tip = f.tips[0];
  assert.ok(start.y < 190 && f.starts[0].y > 190);
  const seed = gate.prepareEdge(logical, { start, tip }); assert.ok(seed, JSON.stringify(gate.stats));
  assert.equal(seed.corridor.gates.find(g => g.kind === 'source-exit').y, 189.99895);
  assert.equal(gate.acceptLine(logical, start, tip), true);
});

test('explicit direct attachments rebind one edge, and complete path coverage includes the arrow centerline', () => {
  const f = fixture(), gate = createDotCorridorGate(f.graph, f.geometry), logical = f.graph.logicalEdges[0];
  const original = gate.prepareEdge(logical); assert.ok(original);
  const changed = { start: p(99.4, 190.2), tip: p(200.2, 25) }, updated = gate.prepareEdge(logical, changed); assert.ok(updated);
  assert.deepEqual(updated.points[0], changed.start); assert.deepEqual(updated.points.at(-1), changed.tip);
  assert.equal(gate.acceptCubicPath(logical, lines(original.points)), false);
  const base = p(changed.tip.x - 2, changed.tip.y + 6);
  assert.equal(gate.acceptLine(logical, changed.start, base), true); // Partial curve span is legal.
  assert.equal(gate.acceptCubicPath(logical, [straight(changed.start, base)]), false); // Arrow span omitted.
  assert.equal(gate.acceptCubicPath(logical, [straight(changed.start, base), straight(base, changed.tip)]), true);
  assert.equal(gate.prepareEdge(logical, { ...changed, start: p(120, 190.2) }), null); // Sibling slot.
  assert.equal(gate.acceptCubicPath(logical, lines(updated.points)), false); // Rejected rebind cannot reuse stale state.
  assert.ok(gate.prepareEdge(logical)); // Original anchors remain available.
});

test('rank gaps and target entry are certified and a between-gate bulge cannot be accepted by endpoint sampling', () => {
  const f = fixture(), gate = createDotCorridorGate(f.graph, f.geometry), logical = f.graph.logicalEdges[0];
  assert.ok(gate.prepareEdge(logical));
  const bad = { start: p(200, 90), first: p(450, 85), second: p(450, 35), end: p(200, 30) };
  assert.equal(gate.acceptLine(logical, bad.start, bad.end), true);
  assert.equal(gate.acceptCubic(logical, bad.start, bad.first, bad.second, bad.end), false);
  const backward = { start: p(200, 90), first: p(200, 110), second: p(200, 20), end: p(200, 30) };
  assert.equal(gate.acceptCubicPath(logical, [backward]), false);
  assert.equal(gate.acceptCubic(logical, p(200, 30), p(200, 30), p(200, 24), p(200, 24)), false);
});

test('zero-height ranks, scientific path numbers and reversed raw arrays preserve output and immutable inputs', () => {
  const f = fixture({ zeroHeight: true });
  f.geometry.edges[0].paths[0] = f.geometry.edges[0].paths[0].replace('M99.5,190.1', 'M9.95e1,1.901e2');
  const baselineGate = createDotCorridorGate(f.graph, f.geometry);
  const baseline = baselineGate.prepareEdge(f.graph.logicalEdges[0]); assert.ok(baseline);
  assert.ok(baselineGate.acceptCubicPath(f.graph.logicalEdges[0], lines(baseline.points)));
  const copy = structuredClone(f); copy.graph.logicalEdges.reverse(); copy.geometry.edges.reverse(); copy.geometry.nodes.reverse();
  const before = JSON.stringify(copy); freeze(copy);
  const shuffled = createDotCorridorGate(copy.graph, copy.geometry), logical = copy.graph.logicalEdges.find(e => e.original.id === 'edge0');
  assert.deepEqual(shuffled.prepareEdge(logical), baseline);
  assert.equal(JSON.stringify(copy), before);
});

test('bounded preparation/proof, diagnostic scope and original exceptions cannot return stale success', () => {
  const f = fixture(), logical = f.graph.logicalEdges[0];
  for (const [options, stat] of [[{ maxDotCorridorRouteWork: 0 }, 'dotCorridorRouteBudgetFallback'],
    [{ dotCorridorMaxGates: 2 }, 'dotCorridorRejectedGateLimit']]) {
    const gate = createDotCorridorGate(f.graph, f.geometry, options);
    assert.equal(gate.prepareEdge(logical), null); assert.equal(gate.stats[stat], 1);
    assert.equal(gate.acceptLine(logical, f.starts[0], f.tips[0]), false);
  }
  const shared = createDotCorridorGate(f.graph, f.geometry, { maxDotCorridorWork: 0 });
  assert.equal(shared.prepareEdge(logical), null); assert.equal(shared.stats.dotCorridorSearchTruncated, true);
  assert.equal(shared.prepareEdge(f.graph.logicalEdges[1]), null); assert.equal(shared.stats.dotCorridorSkippedSearchBudget, 1);
  const sentinel = new Error('original work failure', { cause: new Error('original cause') });
  const gate = createDotCorridorGate(f.graph, f.geometry);
  assert.throws(() => gate.prepareEdge(logical, undefined, () => { throw sentinel; }), e => e === sentinel && e.cause.message === 'original cause');
  assert.ok(gate.prepareEdge(logical));
  assert.throws(() => gate.acceptLine(logical, f.starts[0], f.tips[0], () => { throw sentinel; }), e => e === sentinel);
  assert.throws(() => gate.prepareEdge({ ...logical }), e => e.code === 'AIG_FAST_DOT_CORRIDOR_INPUT' && e.diagnostic.code === e.code);
  const malformed = fixture(); malformed.graph.logicalEdges[0].chain[1] = 999;
  assert.throws(() => createDotCorridorGate(malformed.graph, malformed.geometry), { code: 'AIG_FAST_DOT_CORRIDOR_INPUT' });
  for (const key of Object.keys(DOT_CORRIDOR_DEFAULTS)) assert.throws(() => createDotCorridorGate(f.graph, f.geometry, { [key]: -1 }), { code: 'AIG_FAST_DOT_CORRIDOR_INPUT' });
});
