import { normalizeWorldBounds } from "./world_bounds.js";
import { getReframedViewportTransform } from "./viewport.js";

export function normalizeViewportFrame(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) || value.version !== 1) {
    throw invalidFrame("version", "unsupported-frame");
  }
  if (!Number.isFinite(value.viewBox?.x) || !Number.isFinite(value.viewBox?.y)) {
    throw invalidFrame("viewBox", "invalid-origin");
  }
  const viewBox = normalizeWorldBounds(value.viewBox, { code: "viewport.frame-invalid" });
  const size = value.viewportSize;
  if (viewBox.width <= 0 || viewBox.height <= 0) throw invalidFrame("viewBox", "non-positive-size");
  if (!size || typeof size !== "object" || Array.isArray(size) ||
      ![size.width, size.height].every(Number.isFinite) || size.width <= 0 || size.height <= 0) {
    throw invalidFrame("viewportSize", "non-positive-size");
  }
  return { version: 1, viewBox, viewportSize: { width: size.width, height: size.height } };
}

export function createViewportFrame(viewBox, viewport) {
  return normalizeViewportFrame({ version: 1, viewBox: normalizeWorldBounds(viewBox, { code: "viewport.frame-invalid" }),
    viewportSize: { width: viewport?.width, height: viewport?.height } });
}

// Only an explicit Fit/reset can change a camera's reference without reframe.
// A pan or zoom reaching numeric identity keeps the existing reference.
export function createViewportFrameUpdate({ fitCurrent = false, fitNext = false } = {}, viewBox, viewport) {
  if (fitCurrent) return { viewportFrame: viewBox && viewport?.width > 0 && viewport?.height > 0
    ? createViewportFrame(viewBox, viewport) : null };
  return fitNext ? { viewportFrame: null } : {};
}

export function reframeViewportFromFrame(transform, previousFrame, nextFrame) {
  const previous = normalizeViewportFrame(previousFrame), next = normalizeViewportFrame(nextFrame);
  return getReframedViewportTransform({ transform,
    previousViewBox: previous.viewBox, nextViewBox: next.viewBox,
    previousViewport: previous.viewportSize, nextViewport: next.viewportSize });
}

export function sameViewportFrames(left, right) {
  if (left === right) return true;
  if (!left || !right) return false;
  return left.version === right.version &&
    ["x", "y", "width", "height"].every(key => left.viewBox[key] === right.viewBox[key]) &&
    ["width", "height"].every(key => left.viewportSize[key] === right.viewportSize[key]);
}

function invalidFrame(field, reason) {
  const error = new RangeError(`Invalid viewport frame: ${field} (${reason})`);
  error.code = "viewport.frame-invalid";
  error.diagnostic = { field, reason };
  return error;
}
