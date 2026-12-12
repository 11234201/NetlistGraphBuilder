import { gateRightEdge } from "./conventional_gate_shape.js";
import { resolveNetlistNodeTimingClass } from "./netlist_presentation_policy.js";

const PORTS = new Set(["input", "focus-input", "output", "focus-output"]);
const ROW_LIMIT = 4;
const PITCH = 11;
const FONT = 9;
// Includes the white text halo and the wider, selected silhouette.
const CLEARANCE = 4;
const round = value => Math.round(value * 10) / 10;

// Commit a glyph advance with textLength for both SVG and Canvas. Avoid DOM
// measurement during lazy scene construction and in headless export.
function textWidth(text, fontSize) {
  let em = 0;
  for (const c of text) em += /[ .,:il!]/.test(c) ? 0.3 : /[MW@]|[^\x00-\x7f]/.test(c) ? 1 : 0.57;
  return round(em * fontSize);
}

function badgeContent(node, port) {
  const timing = node.timing;
  const unit = timing.unit === "ps" ? "ps" : "ns";
  const prefix = resolveNetlistNodeTimingClass(node) === "timing-critical" ? "! " : "";
  const groups = new Map();
  let priority;
  for (const badge of timing.badges || []) {
    if (!groups.has(badge.pin)) groups.set(badge.pin, []);
    groups.get(badge.pin).push(badge);
    if (!priority || (badge.metric === "slack" && (priority.metric !== "slack" || badge.value < priority.value))) {
      priority = badge;
    }
  }
  if (!priority) {
    if (Array.isArray(timing.badges)) return null;
    const raw = timing.badge?.label || (Number.isFinite(timing.worstSlack) ? timing.worstSlack.toFixed(3) : "");
    return raw ? { rows: [`${prefix}${raw} ${unit}`] } : null;
  }
  const name = pin => port || pin === node.label ? "" : `${pin} `;
  const metricText = badge => `${badge.metric} ${Number(badge.value).toFixed(3)}`;
  const pins = [priority.pin];
  for (const pin of groups.keys()) if (pin !== priority.pin) pins.push(pin);
  const rows = pins.map((pin, index) =>
    `${index ? "" : prefix}${name(pin)}${groups.get(pin).map(metricText).join(" ")} ${unit}`);
  function alternatives(index) {
    const pin = pins[index], values = groups.get(pin);
    const main = values.find(badge => badge.metric === "slack") || values[0];
    const metric = metricText(main);
    const number = Number(main.value).toFixed(3);
    // Drop long pin names and secondary metrics before squeezing glyphs.
    // The complete row remains in the accessible label and SVG title.
    return [name(pin) + metric, metric, number].map(text => `${index ? "" : prefix}${text} ${unit}`);
  }
  return { rows, alternatives };
}

function fit(content, slot, position) {
  const { x, y, width, anchor, count, linePitch = PITCH, fontSize = FONT } = slot;
  const lines = content.rows.slice(0, count);
  const widths = [];
  for (let i = 0; i < lines.length; i++) {
    let length = textWidth(lines[i], fontSize);
    if (length > width && content.alternatives) {
      const options = content.alternatives(i);
      lines[i] = options.find(text => textWidth(text, fontSize) <= width) || options.at(-1);
      length = textWidth(lines[i], fontSize);
    }
    widths.push(round(Math.max(1, Math.min(length, width))));
  }
  const clipped = lines.length < content.rows.length || lines.some((text, index) => text !== content.rows[index]);
  return { lines, widths, position, x: round(x), y: round(y), linePitch, anchor, fontSize,
    description: clipped ? content.rows.join(" · ") : "" };
}

function gateSlot(node, outline, bottom, left) {
  const { mid, face, backControl } = outline;
  // The left concave edge reaches its rightmost point halfway down the
  // quadratic. The extra XOR arc and horizontal leads are outside it.
  const innerLeft = (face === "curve" ? (outline.left + backControl) / 2 : outline.left) + CLEARANCE;
  let best;
  for (const below of [bottom, !bottom]) {
    const y = mid + (below ? 18 : -12);
    const far = y + (below ? 2.5 + CLEARANCE : -FONT - CLEARANCE);
    if (far <= outline.top || far >= outline.bottom) continue;
    const innerRight = gateRightEdge(outline, far) - CLEARANCE;
    const width = innerRight - innerLeft;
    const slot = { x: left ? innerLeft : innerRight, y, width, anchor: left ? "start" : "end", count: 1 };
    if (width >= 48) return slot;
    if (!best || width > best.width) best = slot;
  }
  // A short triangle or XOR can leave more space in the measured corner
  // outside its contour. Reject that corner when a lead crosses the row.
  for (const below of [bottom, !bottom]) {
    const y = node.y + (below ? node.height - 6 : 12);
    const near = y + (below ? -FONT - CLEARANCE : 2.5 + CLEARANCE);
    if (below ? near <= mid : near >= mid) continue;
    const start = gateRightEdge(outline, near) + CLEARANCE;
    const end = outline.right - CLEARANCE;
    if (end - start <= Math.max(0, best?.width || 0)) continue;
    if (node.ports?.some(pin => ["top", "bottom"].includes(pin.side)
      ? node.x + pin.x >= start - CLEARANCE
      : (pin.direction === "output" || pin.side === "right") &&
        node.y + pin.y >= y - FONT - CLEARANCE && node.y + pin.y <= y + 3 + CLEARANCE)) continue;
    best = { x: left ? start : end, y, width: end - start, anchor: left ? "start" : "end", count: 1 };
    if (best.width >= 48) return best;
  }
  return best?.width > 0 ? best : null;
}

// This descriptor is the only source of badge geometry for renderers,
// operator caption placement and the scene's paint bounds.
export function getTimingBadgeLayout(node, { outline, operator } = {}) {
  if (!node.timing) return null;
  const port = PORTS.has(node.kind);
  const content = badgeContent(node, port);
  if (!content) return null;
  const { x, y, width, height } = node;
  if (port) {
    const input = node.kind === "input" || node.kind === "focus-input";
    return fit(content, { x: x + (width + (input ? -14 : 14)) / 2, y: y + height / 2 + 8,
      width: width - 14 - 2 * CLEARANCE, anchor: "middle", count: 1 }, "port");
  }
  const position = node.timing.badgePosition || "bottom-right";
  const left = position.endsWith("left"), bottom = position.startsWith("bottom");
  if (outline) {
    const slot = gateSlot(node, outline, bottom, left);
    if (slot) return fit(content, slot, position);
  }
  const sequential = operator?.family === "DFF";
  const padding = Math.min(8, height / (sequential ? 12 : 4));
  // Rectangles reserve the two caption rows. Operator captions instead
  // reflow around this descriptor, including shallow legacy Adjust boxes.
  const capacity = operator ? ROW_LIMIT : bottom ? Math.floor((height - padding - 44) / PITCH) : 1;
  const count = Math.max(1, Math.min(content.rows.length, capacity, ROW_LIMIT));
  const linePitch = sequential ? Math.min(PITCH, Math.max(0.01, (height - Math.min(32, height * 0.4)) / (count + 2)))
    : Math.min(PITCH, (height - padding) / count);
  const fontSize = linePitch < PITCH ? round(linePitch * 0.8) : FONT;
  const baseline = bottom ? y + height - padding - (count - 1) * linePitch
    : y + (sequential || linePitch < PITCH ? padding + linePitch * 0.8 : 14);
  return fit(content, { x: left ? x + 6 : x + width - 6, y: baseline, width: width - 12,
    anchor: left ? "start" : "end", count, linePitch, fontSize }, position);
}
