import { snapNodePosition } from "../layout/snap.js";
import { createLatestFrameScheduler } from "./frameScheduler.js";
import { getDraggedNodePosition, sameNodePosition } from "./nodeDrag.js";
import { getViewportHost } from "./viewport_host.js";
import { startPointerSession } from "./pointerSession.js";
import { registerCanvasGesture } from "./canvas_gesture_lifecycle.js";

const previews = new WeakMap();

export function startCanvasNodeDrag({
  event,
  target,
  mount,
  graph,
  node,
  getPreviousPosition,
  updatePosition,
  onPreview,
  onEnd,
  onCommit
}) {
  if (!event || !target || !mount || !graph || !node || typeof updatePosition !== "function") {
    return false;
  }
  const host = getViewportHost(mount);
  const getIdentity = () => host.getMountIdentity?.() || host.getPresentationElement?.();
  const identity = getIdentity();
  const toScene = (point) => host.screenToScene(point.x, point.y);
  const startPoint = toScene(clientPoint(event));
  if (!startPoint) return false;

  event.preventDefault?.();
  const startPosition = { x: node.x, y: node.y };
  const connectedEdgeIds = (graph.edges || [])
    .filter(edge => edge.source === node.id || edge.target === node.id).map(edge => edge.id);
  previews.get(host)?.clear();
  host.beginNodeDragPreview(node.id, connectedEdgeIds, startPosition);
  const preview = {
    clear() {
      if (previews.get(host) !== preview) return;
      previews.delete(host);
      host.endNodeDragPreview();
    }
  };
  previews.set(host, preview);
  let moved = false;
  let latestPosition = startPosition;
  let latestSnap = null;
  const frames = createLatestFrameScheduler((pointer) => {
    if (getIdentity() !== identity || previews.get(host) !== preview) return;
    const point = toScene(pointer);
    if (!point) return;
    const candidate = getDraggedNodePosition(startPosition, startPoint, point);
    const snapResult = snapNodePosition(graph, node.id, candidate);
    const nextPosition = normalizePosition(snapResult.position);
    if (sameNodePosition(getPreviousPosition?.(), nextPosition)) return;
    moved = true;
    latestPosition = nextPosition;
    latestSnap = snapResult.snap || null;
    updatePosition(nextPosition);
    host.updateNodeDragPreview(nextPosition.x - startPosition.x, nextPosition.y - startPosition.y);
    onPreview?.({ position: nextPosition, snap: latestSnap });
  });

  let releaseGesture;
  const finish = startPointerSession({
    target,
    pointerId: event.pointerId,
    className: "is-node-dragging",
    onMove: (moveEvent) => frames.schedule(clientPoint(moveEvent)),
    beforeEnd() {
      try { frames.flush(); }
      catch (error) { preview.clear(); throw error; }
      finally { releaseGesture?.(); }
    },
    onEnd: (endEvent) => {
      const cancelled = endEvent?.type === "pointercancel" || getIdentity() !== identity || previews.get(host) !== preview;
      onEnd?.({ moved, cancelled });
      if (!moved || cancelled) {
        preview.clear();
        return;
      }
      onCommit?.({
        position: latestPosition,
        snap: latestSnap,
        preview,
        cancelled: false
      });
    }
  });
  releaseGesture = registerCanvasGesture(target, () => {
    frames.cancel();
    finish({ type: "pointercancel" });
  });
  return true;
}

function clientPoint(event) {
  const x = Number(event?.clientX);
  const y = Number(event?.clientY);
  return {
    x: Number.isFinite(x) ? x : 0,
    y: Number.isFinite(y) ? y : 0
  };
}

export function normalizePosition(position) {
  return {
    x: round(Math.max(16, Number(position?.x) || 0)),
    y: round(Math.max(16, Number(position?.y) || 0))
  };
}

function round(value) {
  return Math.round(value * 1000) / 1000;
}
