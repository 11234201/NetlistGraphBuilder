import { normalizeNodePosition } from "../layout/nodeOverrides.js";

export function getDraggedNodePosition(
  startPosition,
  startPointer,
  currentPointer
) {
  const position = normalizeNodePosition(startPosition);
  const start = normalizeNodePosition(startPointer), current = normalizeNodePosition(currentPointer);
  return normalizeNodePosition({
    x: round(position.x + (current.x - start.x)),
    y: round(position.y + (current.y - start.y))
  });
}

export function sameNodePosition(left, right) {
  return left?.x === right?.x && left?.y === right?.y;
}

function round(value) {
  const scaled = value * 1000;
  return Number.isFinite(scaled) ? Math.round(scaled) / 1000 : value;
}
