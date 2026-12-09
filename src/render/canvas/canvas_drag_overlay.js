import { applySceneTransform, clearCanvas } from "./canvas_renderer.js";

const MAX_SAVED_PIXELS = 1024 * 1024;
const NODE_PAINT_MARGIN = 5;

export function createCanvasDragOverlay({ scene, painter, baseContext, context, theme }) {
  let active = null;

  function begin(nodeId, edgeIds, view) {
    end();
    const node = scene.indexes.nodeById.get(nodeId);
    if (!node || !view?.width || !view.height) return;
    const stubs = readConnectedStubs(scene, node, edgeIds);
    active = { node, stubs, dx: 0, dy: 0, saved: eraseNode(baseContext, node, view) };
  }

  function update(dx, dy) {
    if (!active || !Number.isFinite(dx) || !Number.isFinite(dy)) return;
    active.dx = dx;
    active.dy = dy;
  }

  function draw(view, detail) {
    clearCanvas(context);
    if (!active || !view?.width || !view.height) return;
    const { node, dx, dy, stubs } = active;
    applySceneTransform(context, view);
    drawStubs(context, stubs, dx, dy, theme.read("path", { class: "wire" }, "edge").stroke);
    context.translate(dx, dy);
    painter.drawNode(context, node, detail);
  }

  function end() {
    restoreNode(baseContext, active?.saved);
    active = null;
    clearCanvas(context);
  }

  function replaceBase(view) {
    if (!active) return;
    active.saved = eraseNode(baseContext, active.node, view);
  }

  return Object.freeze({ begin, update, draw, end, replaceBase, getNodeId: () => active?.node.id ?? null });
}

function readConnectedStubs(scene, node, edgeIds) {
  const wires = new Set();
  for (const edgeId of edgeIds || []) {
    for (const wire of scene.indexes.wireItemsByEdgeId.get(edgeId) || []) wires.add(wire);
  }
  const stubs = [];
  for (const wire of wires) {
    const first = wire.points[0], last = wire.points.at(-1);
    const nearFirst = containsEndpoint(node, first), nearLast = containsEndpoint(node, last);
    if (nearFirst && !nearLast) stubs.push({ point: first, anchor: wire.points[1] });
    if (nearLast && !nearFirst) stubs.push({ point: last, anchor: wire.points.at(-2) });
  }
  return stubs;
}

function containsEndpoint(node, point) {
  return point.x >= node.x - NODE_PAINT_MARGIN && point.x <= node.x + node.width + NODE_PAINT_MARGIN &&
    point.y >= node.y - NODE_PAINT_MARGIN && point.y <= node.y + node.height + NODE_PAINT_MARGIN;
}

function drawStubs(context, stubs, dx, dy, color) {
  if (!stubs.length) return;
  context.globalAlpha = 0.45;
  context.strokeStyle = color;
  context.lineWidth = 1.6;
  context.setLineDash([]);
  context.beginPath();
  for (const { point, anchor } of stubs) {
    const x = point.x + dx, y = point.y + dy;
    context.moveTo(anchor.x, anchor.y);
    if (point.y === anchor.y) context.lineTo(x, anchor.y);
    else context.lineTo(anchor.x, y);
    context.lineTo(x, y);
  }
  context.stroke();
  context.globalAlpha = 1;
}

function eraseNode(context, node, { projection, dpr }) {
  const { x, y, scale } = projection;
  const left = Math.max(0, Math.floor(dpr * (x + (node.x - NODE_PAINT_MARGIN) * scale)));
  const top = Math.max(0, Math.floor(dpr * (y + (node.y - NODE_PAINT_MARGIN) * scale)));
  const right = Math.min(context.canvas.width, Math.ceil(dpr * (x + (node.x + node.width + NODE_PAINT_MARGIN) * scale)));
  const bottom = Math.min(context.canvas.height, Math.ceil(dpr * (y + (node.y + node.height + NODE_PAINT_MARGIN) * scale)));
  const width = right - left, height = bottom - top;
  if (width <= 0 || height <= 0 || width * height > MAX_SAVED_PIXELS) return null;
  const image = context.getImageData(left, top, width, height);
  context.setTransform(1, 0, 0, 1, 0, 0);
  context.clearRect(left, top, width, height);
  return { image, left, top };
}

function restoreNode(context, saved) {
  if (saved) context.putImageData(saved.image, saved.left, saved.top);
}
