import { estimateWireLabelViewportWidth, getWireLabelBox } from "./wireLabelPolicy.js";
import { normalizeWorldBounds } from "../foundation/world_bounds.js";

export const DEFAULT_PIN_NODE_HEIGHT = 36;
export const DEFAULT_INPUT_NODE_HEIGHT = 28;
export const DEFAULT_CELL_PIN_PITCH = 36;

const hasDistributedOutputPorts = node => node.kind === "output" && node.portDescriptors?.length > 1;

export function measureNode(node, cellPinPitch = DEFAULT_CELL_PIN_PITCH) {
  const labelLength = Math.max(
    getLeafDisplayName(node.label).length,
    String(node.subtitle || "").length,
    String(node.title || "").length
  );
  const naturalWidth = labelLength * 7 + 42;
  const descriptorWidths = (node.portDescriptors || []).some(port => validBusWidth(port.busWidth) > 1)
    ? measurePortLabels(node.portDescriptors) : 0;
  const width = node.kind === "hub"
    ? 20
    : node.kind === "cell"
      ? clamp(Math.max(naturalWidth, descriptorWidths), 128, 220)
      : Math.max(92, naturalWidth, Math.min(220, descriptorWidths));
  const pinCount = getMaxPinCount(node);
  const height =
    node.kind === "hub"
      ? 20
      : node.kind === "cell" || node.kind === "wiring"
      ? Math.max(58, cellPinPitch * (pinCount + 1))
      : node.kind === "group" || hasDistributedOutputPorts(node)
        ? Math.max(DEFAULT_PIN_NODE_HEIGHT, cellPinPitch * (pinCount + 1))
      : node.kind === "assign"
        ? 58
        : node.kind === "input" || node.kind === "focus-input" || node.kind === "implicit" || node.kind === "constant"
          ? DEFAULT_INPUT_NODE_HEIGHT
          : DEFAULT_PIN_NODE_HEIGHT;
  return { width, height };
}

export function getLeafDisplayName(value) {
  const text = String(value || "").trim();
  const separator = text.lastIndexOf("/");
  return separator >= 0 && separator < text.length - 1
    ? text.slice(separator + 1)
    : text;
}

export function buildNodePorts(node, size, cellPinPitch = DEFAULT_CELL_PIN_PITCH) {
  if (node.kind === "input" || node.kind === "focus-input" || node.kind === "implicit" || node.kind === "constant") {
    return [{
      pin: node.label,
      direction: "output",
      side: "right",
      ...(validBusWidth(node.busWidth) ? { busWidth: node.busWidth } : {}),
      x: size.width,
      y: size.height / 2
    }];
  }
  if ((node.kind === "output" || node.kind === "focus-output") && !hasDistributedOutputPorts(node)) {
    return [{
      pin: node.label,
      direction: "input",
      side: "left",
      ...(validBusWidth(node.busWidth) ? { busWidth: node.busWidth } : {}),
      x: 0,
      y: size.height / 2
    }];
  }
  if (node.kind === "assign") {
    return [
      { pin: "I", direction: "input", side: "left", x: 0, y: size.height / 2 },
      { pin: "Z", direction: "output", side: "right", x: size.width, y: size.height / 2 }
    ];
  }

  const leftPins = [];
  const rightPins = [];
  const topPins = [];
  const bottomPins = [];
  for (const descriptor of node.portDescriptors || []) {
    const direction = descriptor.direction;
    const side = descriptor.side || (direction === "output" ? "right" : "left");
    const port = {
      pin: descriptor.pin,
      rawPin: descriptor.rawPin,
      ...(descriptor.terminalId ? { terminalId: descriptor.terminalId } : {}),
      direction,
      role: descriptor.role,
      ...(validBusWidth(descriptor.busWidth) ? { busWidth: descriptor.busWidth } : {}),
      side,
      x: side === "right" ? size.width : 0,
      y: 0
    };
    if (side === "top") topPins.push(port);
    else if (side === "bottom") bottomPins.push(port);
    else if (side === "right") rightPins.push(port);
    else leftPins.push(port);
  }

  placePorts(leftPins, size.height, cellPinPitch);
  placePorts(rightPins, size.height, cellPinPitch);
  placeHorizontalPorts(topPins, size.width, 0);
  placeHorizontalPorts(bottomPins, size.width, size.height);
  return [...leftPins, ...topPins, ...bottomPins, ...rightPins];
}

export function getConnectionPoint(node, pin, role) {
  const port = getPort(node, pin, role);
  const x = node.x + (port?.x ?? (role === "source" ? node.width : 0));
  const y = node.y + (port?.y ?? node.height / 2);
  const measuredOffset = node.connectionOffsets?.[role];
  if (measuredOffset) return { x: x + measuredOffset.x, y: y + measuredOffset.y };
  const bubbleOffset =
    role === "source" &&
    node.kind === "cell" &&
    node.outputBubble === true
      ? 10
      : 0;
  return { x: x + bubbleOffset, y };
}

export function getPort(node, pin, role) {
  const preferredDirection = role === "source" ? "output" : "input";
  const directionMatches = (candidate) =>
    candidate.direction === preferredDirection || candidate.direction === "inout";
  // An explicit edge may use an unresolved terminal without proving its logic
  // direction. Retain that exact physical anchor before choosing a fallback.
  const exactMatches = candidate => directionMatches(candidate) || candidate.direction === "unknown";
  return (
    node.ports?.find((candidate) => candidate.id !== undefined && candidate.id === pin && exactMatches(candidate)) ||
    node.ports?.find((candidate) => candidate.pin === pin && exactMatches(candidate)) ||
    node.ports?.find((candidate) => candidate.rawPin === pin && exactMatches(candidate)) ||
    node.ports?.find((candidate) => directionMatches(candidate)) ||
    node.ports?.[0]
  );
}

export function computeBounds(nodes) {
  let width = 0;
  let height = 0;
  for (const node of nodes) {
    width = Math.max(width, node.x + node.width);
    height = Math.max(height, node.y + node.height);
  }
  return { width, height };
}

/**
 * Compute graph bounds from both positioned nodes and routed geometry. Providers
 * must use this after routing so outer lanes and labels cannot be clipped by
 * a node-only viewBox.
 */
export function computeBoundsWithRoutes(nodes = [], edges = [], wireRoutes = []) {
  let minimumX = Infinity;
  let maximumX = -Infinity;
  let minimumY = Infinity;
  let maximumY = -Infinity;
  const includePoint = (point) => {
    if (!point) return;
    if (Number.isFinite(Number(point.x))) {
      minimumX = Math.min(minimumX, Number(point.x));
      maximumX = Math.max(maximumX, Number(point.x));
    }
    if (Number.isFinite(Number(point.y))) {
      minimumY = Math.min(minimumY, Number(point.y));
      maximumY = Math.max(maximumY, Number(point.y));
    }
  };
  const includeLabel = (item, defaultAnchor) => {
    if (!item?.labelPoint || !item.label || item.showLabel === false) return;
    const box = getWireLabelBox(item.labelPoint, estimateWireLabelViewportWidth(item.label), item.labelAnchor || defaultAnchor);
    includePoint({ x: box.left, y: box.top });
    includePoint({ x: box.right, y: box.bottom });
  };
  for (const node of nodes) {
    if (!node) continue;
    includePoint({ x: Number(node.x), y: Number(node.y) });
    includePoint({
      x: Number(node.x) + Number(node.width),
      y: Number(node.y) + Number(node.height)
    });
  }
  for (const edge of edges) {
    for (const point of edge?.points || []) includePoint(point);
    includeLabel(edge, "start");
  }
  for (const route of wireRoutes) {
    for (const segment of route?.segments || []) {
      includePoint(segment.start);
      includePoint(segment.end);
    }
    includeLabel(route, "middle");
    for (const point of route?.junctions || []) includePoint(point);
  }
  if (!Number.isFinite(minimumX)) return { left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 };
  return {
    left: minimumX,
    right: maximumX,
    top: minimumY,
    bottom: maximumY,
    width: Math.max(0, maximumX - minimumX),
    height: Math.max(0, maximumY - minimumY)
  };
}

/** Signed world envelope, without adding the origin or provider presentation margins. */
export function computeWorldBoundsWithRoutes(nodes = [], edges = [], wireRoutes = []) {
  // Strict numeric geometry has a separate single-pass collector: adding its
  // checks to the legacy coercive collector prevents the latter's hot inlining.
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  const includePoint = point => {
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) throw invalidWorldGeometry("point");
    left = Math.min(left, point.x); right = Math.max(right, point.x);
    top = Math.min(top, point.y); bottom = Math.max(bottom, point.y);
  };
  const includeLabel = (item, defaultAnchor) => {
    if (!item?.labelPoint || !item.label || item.showLabel === false) return;
    if (!Number.isFinite(item.labelPoint.x) || !Number.isFinite(item.labelPoint.y)) throw invalidWorldGeometry("labelPoint");
    const box = getWireLabelBox(item.labelPoint, estimateWireLabelViewportWidth(item.label), item.labelAnchor || defaultAnchor);
    includePoint({ x: box.left, y: box.top }); includePoint({ x: box.right, y: box.bottom });
  };
  for (const node of nodes) {
    if (!node || !Number.isFinite(node.width) || !Number.isFinite(node.height) ||
        node.width < 0 || node.height < 0) throw invalidWorldGeometry("node");
    includePoint(node);
    includePoint({ x: node.x + node.width, y: node.y + node.height });
  }
  for (const edge of edges) {
    for (const point of edge?.points || []) includePoint(point);
    includeLabel(edge, "start");
  }
  for (const route of wireRoutes) {
    for (const segment of route?.segments || []) {
      if (!segment || typeof segment !== "object") throw invalidWorldGeometry("segment");
      includePoint(segment.start); includePoint(segment.end);
    }
    for (const point of route?.junctions || []) includePoint(point);
    includeLabel(route, "middle");
  }
  return normalizeWorldBounds(left === Infinity ? { x: 0, y: 0, width: 0, height: 0 }
    : { x: left, y: top, width: right - left, height: bottom - top });
}

function invalidWorldGeometry(field) {
  const error = new RangeError(`World bounds cannot include invalid ${field} geometry`);
  error.code = "geometry.bounds-invalid";
  error.diagnostic = { field, reason: "invalid-geometry" };
  return error;
}

/**
 * Return a viewBox extent that covers both the measured span and its absolute
 * post-translation position.  A span-only extent (`width + margin`) clips a
 * scene whose normalized left/top origin is already greater than the margin.
 */
export function computeSafeLayoutExtent(bounds = {}, margin = 0, minimum = {}) {
  const padding = Math.max(0, Number(margin) || 0);
  const right = Number(bounds.right);
  const bottom = Number(bounds.bottom);
  const width = Number(bounds.width);
  const height = Number(bounds.height);
  return {
    width: Math.max(
      0,
      Number(minimum.width) || 0,
      Number.isFinite(right) ? right : 0,
      (Number.isFinite(width) ? width : 0) + padding
    ),
    height: Math.max(
      0,
      Number(minimum.height) || 0,
      Number.isFinite(bottom) ? bottom : 0,
      (Number.isFinite(height) ? height : 0) + padding
    )
  };
}

/** Describe the retired whole-graph rebase without moving any world geometry. */
export function computeLegacyViewportReference(bounds, margin = 0) {
  const rectangle = normalizeWorldBounds(bounds);
  const legacyViewportTranslation = { x: Math.max(0, -rectangle.x), y: Math.max(0, -rectangle.y) };
  const extent = computeSafeLayoutExtent({
    right: rectangle.x + rectangle.width + legacyViewportTranslation.x,
    bottom: rectangle.y + rectangle.height + legacyViewportTranslation.y,
    width: rectangle.width, height: rectangle.height
  }, margin);
  return {
    legacyViewportBounds: normalizeWorldBounds({ x: 0, y: 0, ...extent }),
    legacyViewportTranslation
  };
}

/** Translate all scene geometry together when a bounded outer lane is negative. */
export function translateLayoutGeometry(nodes = [], edges = [], wireRoutes = [], delta = {}) {
  const dx = Number(delta.x) || 0;
  const dy = Number(delta.y) || 0;
  if (dx === 0 && dy === 0) return;
  const shiftPoint = (point) => point && { x: point.x + dx, y: point.y + dy };
  for (const node of nodes) {
    node.x += dx;
    node.y += dy;
  }
  for (const edge of edges) {
    edge.points = (edge.points || []).map(shiftPoint);
    if (edge.labelPoint) edge.labelPoint = shiftPoint(edge.labelPoint);
  }
  for (const route of wireRoutes) {
    route.segments = (route.segments || []).map((segment) => ({
      ...segment,
      start: shiftPoint(segment.start),
      end: shiftPoint(segment.end)
    }));
    route.junctions = (route.junctions || []).map(shiftPoint);
    if (route.labelPoint) route.labelPoint = shiftPoint(route.labelPoint);
  }
}

function placePorts(ports, height, preferredPitch) {
  if (ports.length === 0) {
    return;
  }
  if (ports.length === 1) {
    ports[0].y = height / 2;
    return;
  }

  const pitch = Number(preferredPitch) || height / (ports.length + 1);
  const span = pitch * (ports.length - 1);
  if (span <= height - pitch) {
    const firstY = (height - span) / 2;
    ports.forEach((port, index) => {
      port.y = firstY + pitch * index;
    });
    return;
  }

  const gap = height / (ports.length + 1);
  ports.forEach((port, index) => {
    port.y = gap * (index + 1);
  });
}

function placeHorizontalPorts(ports, width, y) {
  if (ports.length === 0) return;
  const gap = width / (ports.length + 1);
  ports.forEach((port, index) => {
    port.x = gap * (index + 1);
    port.y = y;
  });
}

function getMaxPinCount(node) {
  if (node.kind === "group") {
    let leftPins = 0;
    let rightPins = 0;
    for (const descriptor of node.portDescriptors || []) {
      if (descriptor.side === "left") leftPins += 1;
      if (descriptor.side === "right") rightPins += 1;
    }
    return Math.max(leftPins, rightPins, 1);
  }
  if (node.kind !== "cell" && node.kind !== "wiring" && !hasDistributedOutputPorts(node)) {
    return 1;
  }

  let leftPins = 0;
  let rightPins = 0;
  for (const descriptor of node.portDescriptors || []) {
    const side = descriptor.side || (descriptor.direction === "output" ? "right" : "left");
    if (side === "left") leftPins += 1;
    if (side === "right") rightPins += 1;
  }
  return Math.max(leftPins, rightPins, 1);
}

export function getPortDisplayLabel(port) {
  const name = String(port.terminalId ?? port.pin ?? "");
  return validBusWidth(port.busWidth) > 1 ? `${name} [${port.busWidth}]` : name;
}

function measurePortLabels(descriptors) {
  let left = 0, right = 0, horizontal = 0;
  for (const descriptor of descriptors) {
    const side = descriptor.side || (descriptor.direction === "output" ? "right" : "left");
    const length = getPortDisplayLabel(descriptor).length * 5.5;
    if (side === "left") left = Math.max(left, length);
    else if (side === "right") right = Math.max(right, length);
    else horizontal = Math.max(horizontal, length);
  }
  return Math.max(left + right + 36, horizontal + 24);
}

function validBusWidth(value) { return Number.isSafeInteger(value) && value > 0 ? value : 0; }

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}
