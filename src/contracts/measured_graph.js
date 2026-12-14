import { immutableSnapshot } from "../foundation/immutable_snapshot.js";
import { readonlyCollection } from "../foundation/readonly_collection.js";

export const MEASURED_GRAPH_CONTRACT = "measured-layout-graph.v1";
const SIDES = new Set(["left", "right", "top", "bottom"]);
const DIRECTIONS = new Set(["input", "output", "inout", "unknown"]);
const measuredSnapshots = new WeakSet();

// Only locally constructed snapshots own immutable port geometry. Diagram
// records, including edge accessors, remain under the caller's control.
export function isMeasuredGraphSnapshot(graph) {
  return measuredSnapshots.has(graph);
}

// Invoke each mapper exactly once. A custom mapper or array species may
// return caller-owned records or retain the result for later mutation.
export function usesStandardArrayMap(values, map) {
  return map === Array.prototype.map && Array.isArray(values) &&
    Object.getPrototypeOf(values) === Array.prototype && !Object.hasOwn(values, "constructor");
}

/** Geometry is supplied by a domain adapter, never inferred by a layout provider. */
export function createMeasuredLayoutGraph(diagram, measurements) {
  if (!Array.isArray(diagram?.nodes) || !Array.isArray(diagram?.edges)) throw new Error("Measured graph requires diagram nodes and edges");
  if (!(measurements?.nodes instanceof Map)) throw new Error("Measured graph requires node measurements");
  const nodes = new Map();
  const seen = new WeakMap();
  let ownedPorts = true;
  for (const node of diagram.nodes) {
    if (typeof node.id !== "string" || !node.id || nodes.has(node.id)) throw new Error(`Invalid measured node id: ${node.id}`);
    const geometry = measurements.nodes.get(node.id);
    if (!geometry || !positive(geometry.width) || !positive(geometry.height)) throw new Error(`Measured node requires finite positive dimensions: ${node.id}`);
    const ids = new Set();
    const raw = geometry.ports || [], map = raw.map;
    if (!usesStandardArrayMap(raw, map)) ownedPorts = false;
    const ports = Reflect.apply(map, raw, [(port) => {
      if (typeof port.id !== "string" || !port.id || ids.has(port.id)) throw new Error(`Invalid measured port id on ${node.id}: ${port.id}`);
      ids.add(port.id);
      if (!SIDES.has(port.side) || !DIRECTIONS.has(port.direction) || !Number.isFinite(port.x) || !Number.isFinite(port.y)) {
        throw Object.assign(new Error(`Invalid measured port geometry: ${node.id}/${port.id}`), {
          code: "geometry.measured-port-invalid", diagnostic: { phase: "measure", entityIds: [node.id], portId: port.id,
            reason: !SIDES.has(port.side) ? "invalid-side" : !DIRECTIONS.has(port.direction) ? "invalid-direction" : "nonfinite-coordinate" }
        });
      }
      // Own the flat geometry record once. Only optional metadata needs the
      // general recursive snapshot path; symbols/functions remain rejected.
      const copy = { ...port };
      if (Object.getOwnPropertySymbols(copy).length) throw new TypeError("Session snapshots do not support Symbol properties");
      for (const key of Object.keys(copy)) copy[key] = immutableSnapshot(copy[key], {}, seen);
      return Object.freeze(copy);
    }]);
    const offsets = geometry.connectionOffsets || {};
    const connectionOffsets = {};
    for (const role of ["source", "target"]) {
      const offset = offsets[role] || { x: 0, y: 0 };
      if (!Number.isFinite(offset.x) || !Number.isFinite(offset.y)) throw new Error(`Invalid measured connection offset: ${node.id}/${role}`);
      connectionOffsets[role] = Object.freeze({ x: offset.x, y: offset.y });
    }
    const portLayout = geometry.portLayout || { mode: "fixed" };
    if (!["fixed", "side-distributed"].includes(portLayout.mode) ||
        (portLayout.mode === "side-distributed" && portLayout.pitch !== null && !positive(portLayout.pitch))) throw new Error(`Invalid measured port layout: ${node.id}`);
    const nodeSpacing = geometry.nodeSpacing;
    if (nodeSpacing !== undefined && (!nodeSpacing || !Number.isFinite(nodeSpacing.vertical) || nodeSpacing.vertical < 0)) {
      throw Object.assign(new Error(`Invalid measured node spacing: ${node.id}`), {
        code: "invalid-node-spacing", diagnostic: { phase: "measure", entityIds: [node.id] }
      });
    }
    nodes.set(node.id, Object.freeze({ width: geometry.width, height: geometry.height,
      ports: Object.freeze(ports), connectionOffsets: Object.freeze(connectionOffsets),
      ...(nodeSpacing === undefined ? {} : { nodeSpacing: Object.freeze({ vertical: nodeSpacing.vertical }) }),
      portLayout: immutableSnapshot(portLayout, {}, seen) }));
  }
  if (nodes.size !== measurements.nodes.size) throw new Error("Measured graph contains unknown node measurements");
  const orderChains = measurements.orderChains || [];
  const orderedIds = new Set();
  const invalidOrderChain = (id) => Object.assign(new Error("Invalid measured node order chain"), {
    code: "invalid-order-chain", diagnostic: { phase: "measure", ...(id ? { entityIds: [id] } : {}) }
  });
  if (!Array.isArray(orderChains)) throw invalidOrderChain();
  for (const chain of orderChains) {
    if (!Array.isArray(chain) || chain.length < 2) throw invalidOrderChain();
    for (const id of chain) {
      if (typeof id !== "string" || !nodes.has(id) || orderedIds.has(id)) throw invalidOrderChain(id);
      orderedIds.add(id);
    }
  }
  const measured = Object.freeze({ contract: MEASURED_GRAPH_CONTRACT, diagram,
    measurements: Object.freeze({ nodes: readonlyCollection(nodes),
      orderGroups: immutableSnapshot(measurements.orderGroups || [], {}, seen),
      orderChains: Object.freeze(orderChains.map((chain) => Object.freeze([...chain]))
        .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)) }) });
  if (ownedPorts) measuredSnapshots.add(measured);
  return measured;
}

function positive(value) { return Number.isFinite(value) && value > 0; }
