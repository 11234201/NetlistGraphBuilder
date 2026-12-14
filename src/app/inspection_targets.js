import { findProviderSelectionNode } from "./provider_source_snapshot.js";
import { createObjectRef } from "../contracts/object_ref.js";
import { graphNodeToObjectRef, graphTerminalPorts, normalizeSignalRange, sameOccurrencePath } from "../domains/netlist/graph_object_refs.js";

export function readInspectionTarget(data) {
  const kind = data.selectionTargetKind;
  const target = kind === "net" ? { kind, name: data.selectionTargetName } : { kind, id: data.selectionTargetId };
  if (!(target.name || kind === "node" && target.id)) return null;
  if (data.selectionTargetTerminal !== undefined) target.terminalId = data.selectionTargetTerminal;
  if (data.selectionTargetModule) {
    target.moduleName = data.selectionTargetModule;
    target.rootModuleName = data.selectionTargetRootModule;
    target.occurrencePath = JSON.parse(data.selectionTargetOccurrence);
    if (!target.rootModuleName || !Array.isArray(target.occurrencePath)) {
      throw Object.assign(new Error("Invalid connection occurrence"), { code: "hierarchy.invalid-identity" });
    }
  }
  if (data.selectionTargetSignalRange !== undefined) {
    target.signalRange = normalizeSignalRange(JSON.parse(data.selectionTargetSignalRange));
    if (!target.signalRange) throw new TypeError("Invalid connection range");
  }
  return target;
}

// Source projections and command receipts use the same target shape. The
// parent binding owns its destination occurrence, even at the root ([]).
export function scopeInspectionTargets(inspection, scope) {
  function target(value) {
    return value ? { ...scope, ...value } : value;
  }
  function row(value) {
    const scoped = { ...value };
    for (const key of ["target", "netTarget", "originalNetTarget", "peerTarget"]) {
      if (value[key]) scoped[key] = target(value[key]);
    }
    for (const key of ["netTargets", "peerTargets", "immediateTargets"]) {
      if (value[key]) scoped[key] = value[key].map(target);
    }
    if (value.bitDetails) scoped.bitDetails = value.bitDetails.map(row);
    return scoped;
  }
  const result = { ...inspection };
  for (const key of ["connections", "connectionSummaries", "hierarchyConnections", "traversal"]) {
    if (inspection[key]) result[key] = inspection[key].map(row);
  }
  if (inspection.busMapping) result.busMapping = { ...inspection.busMapping, rows: inspection.busMapping.rows.map(row) };
  return result;
}

export function sameOccurrence(a, b) {
  return a.moduleName === b.moduleName && a.rootModuleName === b.rootModuleName &&
    sameOccurrencePath(a.occurrencePath, b.occurrencePath);
}

function sameEndpoint(a, b) {
  if (a?.kind !== b.kind || (b.kind === "node" ? a.id !== b.id : a.name !== b.name)) return false;
  // Old links can still select an entire object. A precise link has to
  // match a single proven endpoint, including its slot and requested span.
  if (b.terminalId === undefined && b.signalRange === undefined) return true;
  if (a.terminalId !== b.terminalId) return false;
  const span = b.signalRange;
  if (span === undefined) return !a.signalRange;
  return Boolean(span && a.signalRange && span.signalId === a.signalRange.signalId &&
    span.left === a.signalRange.left && span.right === a.signalRange.right);
}

export function hasInspectionEndpoint(inspection, target) {
  const matches = peer => sameEndpoint(peer, target);
  const connected = row => matches(row.netTarget) || row.netTargets?.some(matches) ||
    row.peerTargets?.some(matches) || row.bitDetails?.some(connected);
  return inspection.connections?.some(connected) || inspection.connectionSummaries?.some(connected) ||
    inspection.traversal?.some(row => row.immediateTargets?.some(matches));
}

export function parentBinding(inspection, target) {
  return inspection.hierarchyConnections?.find(row =>
    sameEndpoint(row.target, target) && sameOccurrence(row.target, target))?.target;
}

// Resolve an inspected source endpoint through its exact occurrence and
// current ROI provenance. Never interpret a source id as a local canvas id.
export function resolveProviderInspectionTarget({ source, target, full, inspection, displayed, accepts }) {
  if (!sameOccurrence(target, source)) {
    if (parentBinding(inspection, target)) {
      return { code: "UNSUPPORTED_ACTION", message: "Open the source module before following its parent connection" };
    }
    return { code: "STALE_REFERENCE", message: "Connection belongs to another occurrence" };
  }
  if (!hasInspectionEndpoint(inspection, target)) {
    return { code: "STALE_REFERENCE", message: "Target is no longer connected to this source" };
  }
  // A Provider source ref names an IR net or formal pin. It cannot
  // represent a subrange, even if a scalar has the same spelling.
  if (target.kind === "net" && target.signalRange) {
    return { code: "UNSUPPORTED_ACTION", message: "Open the source module to follow this signal range" };
  }
  let kind = "net", localId = target.name;
  if (target.kind === "node") {
    const node = full.nodes.find(candidate => candidate.id === target.id);
    kind = node?.kind === "cell" ? "cell" : ["input", "output"].includes(node?.kind) ? "port" : null;
    localId = kind === "cell" ? node.ref?.instance : node?.ref?.name;
  }
  if (!kind || !localId) return { code: "UNSUPPORTED_ACTION", message: "This endpoint has no selectable Provider identity" };
  const expected = { documentId: source.documentId, unitId: source.moduleName, occurrencePath: source.occurrencePath, kind, localId };
  const entity = findProviderSelectionNode(displayed, expected);
  if (!entity) return { code: "OBJECT_NOT_VISIBLE", message: "Connected endpoint is outside the Provider projection" };
  let objectRef = graphNodeToObjectRef(entity, expected);
  if (target.terminalId) {
    if (kind !== "cell" || !graphTerminalPorts(entity, target.terminalId).length) {
      return { code: "OBJECT_NOT_VISIBLE", message: "Connected terminal is outside the Provider projection" };
    }
    if (!entity.ref?.pins?.some(pin => pin.pin === target.terminalId)) {
      return { code: "UNSUPPORTED_ACTION", message: "Open the source module to follow this logical pin" };
    }
    objectRef = createObjectRef({ ...objectRef, terminalId: target.terminalId });
  }
  if (!objectRef || !accepts(objectRef)) {
    return { code: "STALE_REFERENCE", message: "Connection no longer has current display provenance" };
  }
  const identity = kind === "net" ? { kind, id: "net:" + entity.net, name: entity.net, edge: entity }
    : { kind: "node", id: entity.id, node: entity };
  return { projected: { ...identity, sourceProjection: true, objectRef } };
}
