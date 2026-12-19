import { getSceneSpatialIndex } from "../scene_spatial_index.js";
import { getCanvasDetailLevel } from "./canvas_scene_painter.js";

const LARGE_PAINT_THRESHOLD = 6000;
const FRAME_BUDGET_MS = 8;
const OVERVIEW_CHUNK_SIZE = 256;
const DETAIL_CHUNK_SIZE = 24;
const VIEWPORT_MARGIN_PIXELS = 32;

export function createCanvasRenderer({ scene, painter, context, requestFrame, cancelFrame, postTask, now, onPaint, onError }) {
  let paintEpoch = 0;
  let pendingFrame = null;

  function cancel() {
    paintEpoch++;
    if (pendingFrame !== null) cancelFrame(pendingFrame);
    pendingFrame = null;
  }

  function paint(view) {
    cancel();
    const epoch = paintEpoch;
    let nodeIndexes, wireIndexes, detail, nodeCount, wireCount;
    let nextNode = 0;
    let nextWire = 0;

    function current() {
      if (epoch !== paintEpoch) return false;
      if (view.isCurrent()) return true;
      view.onPaintCancelled?.();
      return false;
    }

    function report() {
      if (!view.onProgress) return;
      try {
        view.onProgress({ phase: "render.canvas", detail: "Rendering Canvas",
          completed: nextWire + nextNode, total: nodeCount + wireCount });
      } catch { /* Progress must not interrupt a scheduled paint. */ }
    }

    function schedule(callback) {
      function run() {
        if (!current()) return;
        try { callback(); } catch (error) { onError(error); }
      }
      // Start in the animation frame. During recovery the retained bitmap is
      // already visible. Yield between slices to input instead of occupying
      // the next frame's input dispatch with a draw and a buffer copy.
      if (view.recovery && callback !== start && postTask) {
        postTask(run).catch(error => { if (current()) onError(error); });
        return;
      }
      pendingFrame = requestFrame(() => {
        pendingFrame = null;
        run();
      });
    }

    function start() {
      const deadline = now() + FRAME_BUDGET_MS;
      clearCanvas(context);
      if (view.width <= 0 || view.height <= 0) {
        onPaint(view, 0, 0, "overview");
        return;
      }
      const { projection } = view;
      const visible = visibleGeometry(scene, view);
      nodeIndexes = visible.nodeIndexes;
      wireIndexes = visible.wireIndexes;
      nodeCount = nodeIndexes?.length ?? scene.nodes.length;
      wireCount = wireIndexes?.length ?? scene.wireItems.length;
      report();
      if (!current()) return;
      detail = getCanvasDetailLevel(projection.scale);
      applySceneTransform(context, view);
      if (scene.background?.length) painter.drawBackground(context, scene.background);
      // A clipped query or background can use the whole frame. On the
      // full-scene fast path the first chunk supplies the initial progress.
      if ((nodeIndexes || scene.background?.length) && nodeCount + wireCount > 0 && now() >= deadline) {
        if (current()) schedule(batch);
        return;
      }
      batch(deadline);
    }

    function batch(deadline = now() + FRAME_BUDGET_MS) {
      const sliced = view.initial || nodeCount + wireCount > LARGE_PAINT_THRESHOLD;
      const chunk = detail === "overview" ? OVERVIEW_CHUNK_SIZE : DETAIL_CHUNK_SIZE;
      const compare = view.compare;
      while (nextWire < wireCount) {
        const end = Math.min(nextWire + chunk, wireCount);
        if (detail === "overview") {
          painter.drawOverviewWires(context, scene.wireItems, nextWire, end, view.projection.scale, wireIndexes, compare?.matchedNetNames);
        } else {
          for (; nextWire < end; nextWire++) {
            const wire = scene.wireItems[wireIndexes?.[nextWire] ?? nextWire];
            painter.drawWire(context, wire, detail, compare && (compare.matchedNetNames.has(wire.selectionNet ?? wire.net) ? "matched" : "unmatched"));
          }
        }
        nextWire = end;
        if (sliced && now() >= deadline && nextWire + nextNode < wireCount + nodeCount) return yieldPaint();
      }
      const overview = detail === "overview" && painter.drawOverviewNode;
      let lastFillStyle;
      while (nextNode < nodeCount) {
        const end = Math.min(nextNode + chunk, nodeCount);
        for (; nextNode < end; nextNode++) {
          const node = scene.nodes[nodeIndexes?.[nextNode] ?? nextNode];
          const kind = compare?.unmatchedNodeIds.has(node.id) ? "unmatched" : compare?.matchedNodeIds.has(node.id) ? "matched" : null;
          const mapping = compare?.mappingKinds?.get(node.id);
          if (overview) lastFillStyle = overview(context, node, kind, mapping, lastFillStyle);
          else painter.drawNode(context, node, detail, kind, mapping);
        }
        if (sliced && now() >= deadline && nextNode < nodeCount) return yieldPaint();
      }
      report();
      if (view.recovery && sliced && postTask) schedule(commit);
      else commit();
    }

    function commit() {
      if (current()) onPaint({ ...view, nodeIndexes, wireIndexes }, nodeCount, wireCount, detail);
    }

    function yieldPaint() {
      report();
      if (current()) schedule(batch);
    }

    schedule(start);
  }

  return Object.freeze({ paint, cancel });
}

function visibleGeometry(scene, { width, height, projection }) {
  const { x, y, scale } = projection;
  const region = { left: -x / scale, top: -y / scale, width: width / scale, height: height / scale };
  const margin = VIEWPORT_MARGIN_PIXELS / scale;
  if (region.left - margin <= scene.bounds.x && region.top - margin <= scene.bounds.y &&
      region.left + region.width + margin >= scene.bounds.x + scene.bounds.width &&
      region.top + region.height + margin >= scene.bounds.y + scene.bounds.height) {
    return { nodeIndexes: null, wireIndexes: null };
  }
  return getSceneSpatialIndex(scene).queryViewport(region, margin);
}

export function applySceneTransform(context, { projection, dpr }) {
  const { scale, x, y } = projection;
  context.setTransform(dpr * scale, 0, 0, dpr * scale, dpr * x, dpr * y);
}

export function clearCanvas(context) {
  context.setTransform(1, 0, 0, 1, 0, 0);
  context.clearRect(0, 0, context.canvas.width, context.canvas.height);
}
