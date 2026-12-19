import { DEFAULT_MAXIMUM_MATERIALIZED_BITS } from "../../netlist/connection_resolver.js";

// Display projection only. The full graph keeps the structural driver and
// object identities used by hierarchy, path, timing, and detail queries.
export const NETLIST_BUS_PROJECTION_VERSION = 15;

// Projection shares one per-graph allowance across overlap refinement and
// Split gaps. Label verification bounds a single scan and never spends it.
export const MAXIMUM_PROJECTION_BITS = DEFAULT_MAXIMUM_MATERIALIZED_BITS;
export const MAXIMUM_LABEL_BITS = DEFAULT_MAXIMUM_MATERIALIZED_BITS;

export function validWidth(width) { return Number.isSafeInteger(width) && width > 0 ? width : null; }

export function terminalKey(nodeId, pin) {
  return JSON.stringify([nodeId, pin]);
}

export function formatBusRange({ rootDisplayName, rootName, left, right }) {
  const name = rootDisplayName || rootName || "";
  return `${name}${name.startsWith("\\") ? " " : ""}${formatTapRange({ left, right })}`;
}

export function terminalWidths(nodesByDisplayId, inputCandidates) {
  const widths = new Map();
  for (const [id, node] of nodesByDisplayId) {
    if (inputCandidates) {
      // Defer inherited and computed kinds to the sorted group lookup.
      const kind = Object.getOwnPropertyDescriptor(node, "kind");
      if (!kind || !("value" in kind) || kind.value === "input") inputCandidates.add(id);
    }
    const descriptors = node.portDescriptors;
    if (!descriptors) continue;
    // Missing descriptors fall back to the node width or one. On scalar
    // nodes keep only wide pins, respecting the last descriptor for each pin.
    let pins;
    const entries = descriptors.map(port => [port.pin, terminalDescriptorWidth(port)]);
    for (const [pin, width] of entries) {
      if (width > 1 || "busWidth" in node) (pins ??= new Map()).set(pin, width);
      else pins?.delete(pin);
    }
    if (pins?.size) widths.set(id, pins);
  }
  return widths;
}

export function terminalDescriptorWidth(port) {
  for (const width of [port.busWidth, port.actualWidth, port.formalWidth]) {
    if (Number.isSafeInteger(width) && width > 0) return width;
  }
  return 1;
}

export function formatTapRange(span) {
  if (!Number.isSafeInteger(span?.left) || !Number.isSafeInteger(span?.right)) return null;
  return span.left === span.right ? `[${span.left}]` : `[${span.left}:${span.right}]`;
}

export function compare(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}
