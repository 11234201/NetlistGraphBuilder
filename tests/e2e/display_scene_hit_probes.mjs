// Keep this function self-contained. The browser benchmark installs the same
// sampler into its test-only module response that the mapped audit imports.
export function measureDisplaySceneHits(scene, index) {
  const rank = { "bus-tap": 0, pin: 1, node: 2, port: 2, wire: 3 };
  const visible = index.queryViewport(scene.bounds);
  if (visible.nodeIndexes.length !== scene.nodes.length || visible.wireIndexes.length !== scene.wireItems.length ||
      !visible.nodeIndexes.every((id, i) => id === i) || !visible.wireIndexes.every((id, i) => id === i)) {
    throw new Error("Full viewport must enumerate each displayed item once in scene order");
  }
  const boxCenter = ({ x, y, width, height }) => ({ x: x + width / 2, y: y + height / 2 });
  const wireCenter = ({ points }) => {
    const point = Math.floor(points.length / 2);
    const start = points[point - 1], end = points[point];
    return { x: start.x / 2 + end.x / 2, y: start.y / 2 + end.y / 2 };
  };
  const pins = scene.nodes.flatMap(node => node.ports.filter(port => port.hitEnabled !== false));
  const taps = scene.nodes.flatMap(node => node.busTaps.filter(tap => tap.kind !== "wire"));
  const groups = [
    { kind: "node", size: scene.nodes.length, point: i => boxCenter(scene.nodes[i]) },
    { kind: "wire", size: scene.wireItems.length, point: i => wireCenter(scene.wireItems[i]) },
    { kind: "pin", size: pins.length, point: i => pins[i] },
    { kind: "bus-tap", size: taps.length, point: i => boxCenter(taps[i]) }
  ].filter(group => group.size > 0);
  if (!groups.length) throw new Error("Sampled scene must contain displayed geometry");
  let state = 0x49d8a31c;
  const timings = [];
  for (let probe = 0; probe < 500; probe++) {
    const group = groups[probe % groups.length];
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const { x, y } = group.point(state % group.size);
    const started = performance.now();
    const hit = index.hitTestPoint(x, y, 0.1);
    timings.push(performance.now() - started);
    // At crossings, occluding shapes may have higher priority than the
    // sampled item. Focused tests cover equal-priority ties and exact shapes.
    if (!hit || !(rank[hit.kind] <= rank[group.kind])) throw new Error(`Expected ${group.kind} hit at ${x}, ${y}`);
  }
  timings.sort((a, b) => a - b);
  return { maximumHitMs: timings.at(-1), p95HitMs: timings[Math.ceil(timings.length * 0.95) - 1],
    hitProbes: timings.length, nodes: visible.nodeIndexes.length, wireItems: visible.wireIndexes.length };
}
