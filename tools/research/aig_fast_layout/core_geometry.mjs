import { compare, FastLayoutError } from "./core_graph.mjs";

export function buildGeometry(graph, options, tick) {
  const { nodes, logicalEdges, realNodeCount, rowHeights } = graph;
  if (!realNodeCount) return { geometry: { kind: "curve-geometry.v1", bounds: { width: 1, height: 1 }, nodes: [], edges: [] }, stats: { cubicSegments: 0 } };
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const node of nodes) {
    tick();
    minX = Math.min(minX, node.x - node.width / 2); maxX = Math.max(maxX, node.x + node.width / 2);
    minY = Math.min(minY, node.y - node.height / 2); maxY = Math.max(maxY, node.y + node.height / 2);
  }
  const offsetX = options.padding - minX, offsetY = options.padding - minY;
  for (const node of nodes) { node.x += offsetX; node.y += offsetY; }
  const outputNodes = nodes.slice(0, realNodeCount).map(node => {
    const shapes = node.source.shapes.map(shape => translateShape(shape, node, tick));
    const labels = node.source.labels.map(label => {
      tick();
      if (![label.x, label.y].every(Number.isFinite)) throw new FastLayoutError("AIG_FAST_MEASUREMENT", "Label coordinates must be finite", { nodeId: node.id });
      return { ...label, x: label.x + node.x, y: label.y + node.y };
    });
    return { id: node.id, x: node.x - node.width / 2, y: node.y - node.height / 2,
      width: node.width, height: node.height, center: { x: node.x, y: node.y }, shapes, labels };
  });
  const inputs = new Map(), outputs = new Map();
  for (const edge of logicalEdges) {
    if (!inputs.has(edge.target)) inputs.set(edge.target, []);
    inputs.get(edge.target).push(edge);
    if (!outputs.has(edge.source)) outputs.set(edge.source, []);
    outputs.get(edge.source).push(edge);
  }
  const slots = new Map(), sourceSlots = new Map();
  for (const group of inputs.values()) {
    group.sort((a, b) => {
      tick();
      const geometric = options.attachmentPolicy === "ordered"
        ? nodes[a.chain.at(-2)].x - nodes[b.chain.at(-2)].x || compare(a.original.source, b.original.source) : 0;
      return geometric || a.original.slot - b.original.slot || compare(a.original.id, b.original.id);
    });
    for (let i = 0; i < group.length; i++) slots.set(group[i], { index: i, count: group.length });
  }
  for (const group of outputs.values()) {
    group.sort((a, b) => {
      tick();
      return nodes[a.chain[1]].x - nodes[b.chain[1]].x || compare(a.original.target, b.original.target) ||
        a.original.slot - b.original.slot || compare(a.original.id, b.original.id);
    });
    for (let i = 0; i < group.length; i++) sourceSlots.set(group[i], { index: i, count: group.length });
  }
  let cubicSegments = 0;
  const outputEdges = logicalEdges.map(edge => {
    tick();
    const source = nodes[edge.source], target = nodes[edge.target];
    const slot = slots.get(edge), sourceSlot = sourceSlots.get(edge);
    // Logical fanin slots retain their identity. Their geometric left/right
    // positions are free in the AIG drawing contract; ordering by the adjacent
    // proper-layer neighbor avoids unnecessary twists near the node boundary.
    const targetDx = options.attachmentPolicy === "ordered" ? distributedOffset(slot, target.width)
      : (slot.index - (slot.count - 1) / 2) * Math.min(12, target.width * 0.36 / Math.max(1, slot.count - 1));
    const sourceDx = options.attachmentPolicy === "ordered" ? distributedOffset(sourceSlot, source.width) : 0;
    const sourceAnchor = attachment(source, sourceDx, "top", tick);
    // Keep the serialized four-decimal curve outside its incident shape. A
    // true boundary point can round inward; this geometric clearance does not
    // weaken the independent collision evaluator. Zero retains the old study.
    sourceAnchor.y -= options.endpointClearance;
    const tip = attachment(target, targetDx, "bottom", tick);
    const base = { x: tip.x, y: tip.y + options.arrowLength };
    const points = [sourceAnchor];
    push(points, { x: sourceAnchor.x, y: Math.min(sourceAnchor.y, source.y - rowHeights[source.rank] / 2) });
    // Each intermediate row has a reserved dummy column. Cross-row movement
    // happens only in the empty layer gap; within a row the curve is vertical.
    // Thus node avoidance follows the separation constraints, without a global
    // obstacle scan or edge-by-edge repair loop.
    for (let i = 1; i < edge.chain.length - 1; i++) {
      tick();
      const dummy = nodes[edge.chain[i]];
      push(points, { x: dummy.x, y: dummy.y + rowHeights[dummy.rank] / 2 });
      push(points, { x: dummy.x, y: dummy.y - rowHeights[dummy.rank] / 2 });
    }
    push(points, { x: base.x, y: Math.max(base.y, target.y + rowHeights[target.rank] / 2) });
    push(points, base);
    let path = `M${pointText(points[0])}`;
    for (let i = 1; i < points.length; i++) {
      tick();
      const previous = points[i - 1], current = points[i];
      const dy = previous.y - current.y;
      if (dy < -0.00001) throw new FastLayoutError("AIG_FAST_ROUTE_DIRECTION", "Curve cannot advance monotonically through the layer corridor", { edgeId: edge.original.id, segment: i });
      const handle = Math.max(0, dy) * (previous.x === current.x ? 1 / 3 : 0.45);
      path += ` C${pointText({ x: previous.x, y: previous.y - handle })} ${pointText({ x: current.x, y: current.y + handle })} ${pointText(current)}`;
      cubicSegments++;
    }
    return { id: edge.original.id, source: source.id, target: target.id, paths: [path],
      arrows: [{ type: "polygon", points: [tip, { x: base.x + options.arrowHalfWidth, y: base.y }, { x: base.x - options.arrowHalfWidth, y: base.y }] }], labels: [] };
  });
  return { geometry: { kind: "curve-geometry.v1", bounds: { width: maxX - minX + 2 * options.padding,
    height: maxY - minY + 2 * options.padding }, nodes: outputNodes, edges: outputEdges },
    stats: { cubicSegments, attachmentPolicy: options.attachmentPolicy, endpointClearance: options.endpointClearance,
      routingPolicy: "Vertical row corridors and monotone cubic transitions in layer gaps", curveQualityVerified: false } };
}

function distributedOffset(slot, width) {
  return slot.count > 1 ? (slot.index / (slot.count - 1) - 0.5) * width * 0.44 : 0;
}

function push(points, point) {
  const previous = points.at(-1);
  if (Math.abs(previous.x - point.x) + Math.abs(previous.y - point.y) > 0.000001) points.push(point);
}
const number = value => Number(value.toFixed(4));
const pointText = point => `${number(point.x)},${number(point.y)}`;

function translateShape(shape, node, tick) {
  tick();
  if (shape.type === "ellipse") {
    if (![shape.cx, shape.cy, shape.rx, shape.ry].every(Number.isFinite) || shape.rx <= 0 || shape.ry <= 0) throw new FastLayoutError("AIG_FAST_MEASUREMENT", "Invalid measured ellipse", { nodeId: node.id });
    return { ...shape, cx: shape.cx + node.x, cy: shape.cy + node.y };
  }
  if (shape.type === "polygon" && Array.isArray(shape.points) && shape.points.length >= 3) {
    return { ...shape, points: shape.points.map(point => {
      tick();
      if (![point.x, point.y].every(Number.isFinite)) throw new FastLayoutError("AIG_FAST_MEASUREMENT", "Invalid measured polygon", { nodeId: node.id });
      return { x: point.x + node.x, y: point.y + node.y };
    }) };
  }
  throw new FastLayoutError("AIG_FAST_NODE_SHAPE", "Prototype supports measured ellipse and polygon nodes", { nodeId: node.id, shape: shape.type });
}

function attachment(node, dx, side, tick) {
  const shape = node.source.shapes[0];
  let y;
  if (shape.type === "ellipse") {
    const ratio = (dx - shape.cx) / shape.rx;
    if (Math.abs(ratio) > 1) throw new FastLayoutError("AIG_FAST_ATTACHMENT", "Attachment lies outside ellipse", { nodeId: node.id });
    y = shape.cy + (side === "top" ? -1 : 1) * shape.ry * Math.sqrt(Math.max(0, 1 - ratio * ratio));
  } else if (shape.type === "polygon") {
    let low = Infinity, high = -Infinity;
    for (let i = 0; i < shape.points.length; i++) {
      tick();
      const first = shape.points[i], second = shape.points[(i + 1) % shape.points.length];
      if (Math.abs(first.x - second.x) < 0.000001) {
        if (Math.abs(dx - first.x) < 0.000001) { low = Math.min(low, first.y, second.y); high = Math.max(high, first.y, second.y); }
      } else if (dx >= Math.min(first.x, second.x) - 0.000001 && dx <= Math.max(first.x, second.x) + 0.000001) {
        const ordinate = first.y + (dx - first.x) / (second.x - first.x) * (second.y - first.y);
        low = Math.min(low, ordinate); high = Math.max(high, ordinate);
      }
    }
    y = side === "top" ? low : high;
    if (!Number.isFinite(y)) throw new FastLayoutError("AIG_FAST_ATTACHMENT", "Attachment ray misses polygon", { nodeId: node.id, dx });
  } else throw new FastLayoutError("AIG_FAST_NODE_SHAPE", "Unsupported attachment shape", { nodeId: node.id });
  return { x: node.x + dx, y: node.y + y };
}
