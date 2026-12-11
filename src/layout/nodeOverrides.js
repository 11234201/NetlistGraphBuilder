export function applyNodePositionOverrides(nodes, nodePositions) {
  if (!nodePositions) return;
  for (const node of nodes) {
    const override = getOverride(nodePositions, node.id);
    if (!override) continue;
    const x = Number(override.x);
    const y = Number(override.y);
    if (Number.isFinite(x)) node.x = x;
    if (Number.isFinite(y)) node.y = y;
  }
}

export function applyNodeSizeOverride(size, nodeSizes, nodeId) {
  const override = getOverride(nodeSizes, nodeId);
  if (!override) return size;
  const width = Number(override.width);
  const height = Number(override.height);
  return {
    width: Number.isFinite(width) ? clamp(width, 24, 420) : size.width,
    height: Number.isFinite(height) ? clamp(height, 12, 260) : size.height
  };
}

export function normalizeNodeOverrides(value) {
  if (value instanceof Map) return value;
  if (Array.isArray(value)) {
    return new Map(value.filter((item) => item?.id).map((item) => [item.id, item]));
  }
  return new Map(Object.entries(value || {}));
}

/** Canonical finite world position; numeric strings remain supported at input boundaries. */
export function normalizeNodePosition(value, { code = "layout.invalid-node-position" } = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalidPosition(code, "position");
  return { x: positionCoordinate(value.x, code, "x"), y: positionCoordinate(value.y, code, "y") };
}

/** Preserve already numeric maps; copy only when input values need coercion. */
export function normalizeNodePositionOverrides(value) {
  const positions = normalizeNodeOverrides(value);
  let normalized = null;
  for (const [nodeId, position] of positions) {
    const next = normalizeNodePosition(position);
    if (next.x !== position.x || next.y !== position.y) {
      normalized ||= new Map(positions);
      normalized.set(nodeId, next);
    }
  }
  return normalized || positions;
}

function positionCoordinate(value, code, field) {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) throw invalidPosition(code, field);
  const coordinate = Number(value);
  if (!Number.isFinite(coordinate)) throw invalidPosition(code, field);
  return coordinate;
}

function invalidPosition(code, field) {
  const error = new RangeError("Node position requires finite x and y coordinates");
  error.code = code;
  error.diagnostic = { field, reason: "invalid-coordinate" };
  return error;
}

function getOverride(overrides, nodeId) {
  if (!overrides) return null;
  if (overrides instanceof Map) return overrides.get(nodeId);
  if (Array.isArray(overrides)) return overrides.find((item) => item?.id === nodeId);
  if (typeof overrides === "object") {
    return Object.hasOwn(overrides, nodeId) ? overrides[nodeId] : null;
  }
  return null;
}

function clamp(value, minimum, maximum) {
  return Math.max(minimum, Math.min(maximum, value));
}
