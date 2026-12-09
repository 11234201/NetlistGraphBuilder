const MINIMUM_MAX_SCALE = 2;
const MAX_CELL_MAGNIFICATION = 2;

export function getAdaptiveMaxScale(viewBoxWidth, viewportWidth, viewBoxHeight, viewportHeight) {
  const ratio = getViewportUnitRatio(viewBoxWidth, viewportWidth, viewBoxHeight, viewportHeight);
  return Math.max(MINIMUM_MAX_SCALE, ratio * MAX_CELL_MAGNIFICATION);
}

export function getReadableObjectScale(options) {
  const {
    viewBoxWidth,
    viewportWidth,
    viewBoxHeight,
    viewportHeight,
    objectWidth = 100,
    targetPixels = 140,
    currentScale = 1
  } = options;
  const width = Math.max(1, Number(objectWidth) || 1);
  const readableScale = (
    targetPixels * getViewportUnitRatio(viewBoxWidth, viewportWidth, viewBoxHeight, viewportHeight)
  ) / width;
  return clamp(
    Math.max(currentScale, readableScale),
    1.8,
    getAdaptiveMaxScale(viewBoxWidth, viewportWidth, viewBoxHeight, viewportHeight)
  );
}

export function getFocusedObjectTransform(options) {
  const viewBoxWidth = positiveNumber(options?.viewBox?.width, 1);
  const viewBoxHeight = positiveNumber(options?.viewBox?.height, 1);
  const viewportWidth = positiveNumber(options?.viewportWidth, 1);
  const viewportHeight = Number(options?.viewportHeight);
  const objectWidth = positiveNumber(options?.bounds?.width, 1);
  const targetPixels = positiveNumber(options?.targetPixels, 320);
  const minimumScale = positiveNumber(options?.minimumScale, 0.25);
  const maximumScale = positiveNumber(
    options?.maximumScale,
    getAdaptiveMaxScale(viewBoxWidth, viewportWidth, viewBoxHeight, viewportHeight)
  );
  const scale = clamp(
    (
      targetPixels * getViewportUnitRatio(
        viewBoxWidth,
        viewportWidth,
        viewBoxHeight,
        viewportHeight
      )
    ) / objectWidth,
    Math.min(minimumScale, maximumScale),
    Math.max(minimumScale, maximumScale)
  );
  const centerX = finiteNumber(options?.bounds?.x, 0) + objectWidth / 2;
  const centerY = finiteNumber(options?.bounds?.y, 0) + positiveNumber(options?.bounds?.height, 1) / 2;
  return {
    x: finiteNumber(options?.viewBox?.x, 0) + viewBoxWidth / 2 - centerX * scale,
    y: finiteNumber(options?.viewBox?.y, 0) + viewBoxHeight / 2 - centerY * scale,
    scale
  };
}

export function getZoomStep(viewBoxWidth, viewportWidth) {
  const ratio = safeRatio(viewBoxWidth, viewportWidth);
  if (ratio >= 100) {
    return 1.5;
  }
  if (ratio >= 20) {
    return 1.3;
  }
  return 1.12;
}

export function getZoomedTransform(
  transform,
  point,
  deltaY,
  viewBoxWidth,
  viewportWidth,
  minScale = 0.25,
  viewBoxHeight,
  viewportHeight
) {
  const oldScale = positiveNumber(transform?.scale, 1);
  const oldX = finiteNumber(transform?.x, 0);
  const oldY = finiteNumber(transform?.y, 0);
  const zoomStep = getZoomStep(viewBoxWidth, viewportWidth);
  const maxScale = getAdaptiveMaxScale(
    viewBoxWidth,
    viewportWidth,
    viewBoxHeight,
    viewportHeight
  );
  const nextScale = clamp(
    oldScale * (deltaY < 0 ? zoomStep : 1 / zoomStep),
    minScale,
    maxScale
  );
  const ratio = nextScale / oldScale;
  return {
    x: point.x - (point.x - oldX) * ratio,
    y: point.y - (point.y - oldY) * ratio,
    scale: nextScale
  };
}

export function getSteppedZoomedTransform(
  transform,
  point,
  steps,
  viewBoxWidth,
  viewportWidth,
  minScale = 0.25,
  viewBoxHeight,
  viewportHeight
) {
  const direction = steps < 0 ? -1 : 1;
  const count = Math.abs(Math.trunc(steps));
  let next = transform;
  for (let index = 0; index < count; index += 1) {
    const candidate = getZoomedTransform(
      next,
      point,
      direction,
      viewBoxWidth,
      viewportWidth,
      minScale,
      viewBoxHeight,
      viewportHeight
    );
    if (candidate.scale === next.scale) break;
    next = candidate;
  }
  return next;
}

export function getPannedTransform(transform, startClient, currentClient, viewBox, viewport) {
  const viewportWidth = positiveNumber(viewport?.width, 1);
  const viewportHeight = positiveNumber(viewport?.height, 1);
  const viewBoxWidth = positiveNumber(viewBox?.width, viewportWidth);
  const viewBoxHeight = positiveNumber(viewBox?.height, viewportHeight);
  const viewportUnitRatio = getActualViewportUnitRatio(
    viewBoxWidth,
    viewportWidth,
    viewBoxHeight,
    viewportHeight
  );
  const startX = finiteNumber(startClient?.x, 0);
  const startY = finiteNumber(startClient?.y, 0);
  const currentX = finiteNumber(currentClient?.x, startX);
  const currentY = finiteNumber(currentClient?.y, startY);
  return {
    ...transform,
    x: finiteNumber(transform?.x, 0) + (currentX - startX) * viewportUnitRatio,
    y: finiteNumber(transform?.y, 0) + (currentY - startY) * viewportUnitRatio
  };
}

export function clientPointToViewBox(client, viewport, viewBox) {
  return createViewportProjection(viewport, viewBox).screenToViewport(
    finiteNumber(client?.x, 0), finiteNumber(client?.y, 0)
  );
}

export function formatViewportTransform(transform) {
  const { scale, translatedX, translatedY } = svgViewportComponents(transform);
  return `scale(${scale}) translate(${translatedX} ${translatedY})`;
}

// Convert between CSS pixels and the same xMidYMid meet coordinates used
// by SVG. User translation lives in viewport units, before CSS fit scaling.
export function createViewportProjection(viewport, viewBox, transform = {}) {
  const width = positiveNumber(viewport?.width, 1);
  const height = positiveNumber(viewport?.height, 1);
  const boxWidth = positiveNumber(viewBox?.width, width);
  const boxHeight = positiveNumber(viewBox?.height, height);
  const fitScale = Math.min(width / boxWidth, height / boxHeight);
  const originX = (width - boxWidth * fitScale) / 2 - finiteNumber(viewBox?.x, 0) * fitScale;
  const originY = (height - boxHeight * fitScale) / 2 - finiteNumber(viewBox?.y, 0) * fitScale;
  const x = originX + finiteNumber(transform.x, 0) * fitScale;
  const y = originY + finiteNumber(transform.y, 0) * fitScale;
  const scale = fitScale * positiveNumber(transform.scale, 1);
  const left = finiteNumber(viewport?.left, 0);
  const top = finiteNumber(viewport?.top, 0);
  return {
    x, y, scale, fitScale,
    screenToViewport(clientX, clientY) {
      return { x: (clientX - left - originX) / fitScale, y: (clientY - top - originY) / fitScale };
    },
    screenToScene(clientX, clientY) {
      return { x: (clientX - left - x) / scale, y: (clientY - top - y) / scale };
    },
    sceneToScreen(sceneX, sceneY) {
      return { x: left + x + sceneX * scale, y: top + y + sceneY * scale };
    }
  };
}

export function svgViewportComponents(transform) {
  const scale = positiveNumber(transform?.scale, 1);
  const translatedX = finiteNumber(transform?.x, 0) / scale;
  const translatedY = finiteNumber(transform?.y, 0) / scale;
  return { scale: round(scale), translatedX: round(translatedX), translatedY: round(translatedY) };
}

// The SVG itself uses xMidYMid meet. Preserve the world point at its centre
// and the actual pixel magnification when the containing UI changes size.
export function getResizedViewportTransform(transform, viewBox, previousSize, nextSize) {
  const original = { x: Number(transform?.x), y: Number(transform?.y), scale: Number(transform?.scale) };
  const dimensions = [viewBox?.width, viewBox?.height, previousSize?.width, previousSize?.height, nextSize?.width, nextSize?.height];
  if (dimensions.some((value) => !Number.isFinite(value) || value <= 0) ||
      !Object.values(original).every(Number.isFinite) || original.scale <= 0) return { ...transform };
  const oldFit = Math.min(previousSize.width / viewBox.width, previousSize.height / viewBox.height);
  const newFit = Math.min(nextSize.width / viewBox.width, nextSize.height / viewBox.height);
  const scale = original.scale * oldFit / newFit;
  const centerX = finiteNumber(viewBox.x, 0) + viewBox.width / 2;
  const centerY = finiteNumber(viewBox.y, 0) + viewBox.height / 2;
  const ratio = scale / original.scale;
  const next = {
    x: centerX - (centerX - original.x) * ratio,
    y: centerY - (centerY - original.y) * ratio,
    scale
  };
  return Object.values(next).every(Number.isFinite) ? next : { ...transform };
}

// Pointer coordinates follow the actual xMidYMid meet scale, including SVGs
// magnified above their viewBox size. Zoom/readability policy keeps its own floor.
function getActualViewportUnitRatio(viewBoxWidth, viewportWidth, viewBoxHeight, viewportHeight) {
  return Math.max(viewBoxWidth / viewportWidth, viewBoxHeight / viewportHeight);
}

function safeRatio(viewBoxWidth, viewportWidth) {
  const rawViewportWidth = Number(viewportWidth);
  const width = Number.isFinite(rawViewportWidth) && rawViewportWidth > 0 ? rawViewportWidth : 1;
  const rawViewBoxWidth = Number(viewBoxWidth);
  const graphWidth = Number.isFinite(rawViewBoxWidth) && rawViewBoxWidth > 0 ? rawViewBoxWidth : width;
  return Math.max(1, graphWidth / width);
}

function getViewportUnitRatio(viewBoxWidth, viewportWidth, viewBoxHeight, viewportHeight) {
  const hasHeightRatio = Number.isFinite(Number(viewBoxHeight)) && Number(viewBoxHeight) > 0 &&
    Number.isFinite(Number(viewportHeight)) && Number(viewportHeight) > 0;
  return Math.max(
    safeRatio(viewBoxWidth, viewportWidth),
    hasHeightRatio ? safeRatio(viewBoxHeight, viewportHeight) : 1
  );
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function positiveNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function finiteNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function round(value) {
  return Math.round(value * 1000) / 1000;
}
