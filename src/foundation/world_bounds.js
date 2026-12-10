/**
 * A world rectangle has a signed origin and non-negative spans. Missing origins
 * adapt the public width/height-only input; explicit malformed values never
 * silently become a zero-origin rectangle.
 */
export function normalizeWorldBounds(value, { code = "geometry.bounds-invalid" } = {}) {
  const x = value?.x === undefined ? 0 : value.x;
  const y = value?.y === undefined ? 0 : value.y;
  const width = value?.width;
  const height = value?.height;
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      ![x, y, width, height].every(Number.isFinite) || width < 0 || height < 0 ||
      !Number.isFinite(x + width) || !Number.isFinite(y + height)) {
    const error = new RangeError("World bounds require finite coordinates and non-negative finite spans");
    error.code = code;
    error.diagnostic = { code, field: "bounds", reason: "invalid-rectangle" };
    throw error;
  }
  return { x, y, width, height };
}

/** Explicit bounds are authoritative; legacy extents are anchored at (0,0). */
export function getGraphBounds(graph) {
  if (graph && Object.hasOwn(graph, "bounds")) return normalizeWorldBounds(graph.bounds);
  return normalizeWorldBounds({ x: 0, y: 0, width: Number(graph?.width), height: Number(graph?.height) });
}
