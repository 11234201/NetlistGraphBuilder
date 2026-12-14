import { findProviderSelectionNode } from "./provider_source_snapshot.js";
import { graphNodeToObjectRef } from "../domains/netlist/graph_object_refs.js";

// Source projections and command receipts use the same target shape. The
// parent binding owns its destination occurrence, even at the root ([]).
export function scopeInspectionTargets(inspection, scope) {
  function target(value) {
    return value ? { ...scope, ...value } : value;
  }
  function row(value) {
    const scoped = { ...value };
    for (const key of ["target", "netTarget", "peerTarget"]) {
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
    JSON.stringify(a.occurrencePath) === JSON.stringify(b.occurrencePath);
}

export function sameEndpoint(a, b) {
  return a?.kind === b.kind && (b.kind === "node" ? a.id === b.id : a.name === b.name);
}

// Resolve an inspected source endpoint through its exact occurrence and
// current ROI provenance. Never interpret a source id as a local canvas id.
export function resolveProviderInspectionTarget({ source, target, full, inspection, displayed, accepts }) {
  const matches = peer => sameEndpoint(peer, target);
  if (!sameOccurrence(target, source)) {
    if (inspection.hierarchyConnections?.some(row => matches(row.target) && sameOccurrence(row.target, target))) {
      return { code: "UNSUPPORTED_ACTION", message: "Open the source module before following its parent connection" };
    }
    return { code: "STALE_REFERENCE", message: "Connection belongs to another occurrence" };
  }
  const connected = row => matches(row.netTarget) || row.peerTargets?.some(matches) || row.bitDetails?.some(connected);
  if (!inspection.connections?.some(connected) && !inspection.connectionSummaries?.some(connected) &&
      !inspection.traversal?.some(row => row.immediateTargets?.some(matches))) {
    return { code: "STALE_REFERENCE", message: "Target is no longer connected to this source" };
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
  const objectRef = graphNodeToObjectRef(entity, expected);
  if (!objectRef || !accepts(objectRef)) {
    return { code: "STALE_REFERENCE", message: "Connection no longer has current display provenance" };
  }
  const identity = kind === "net" ? { kind, id: "net:" + entity.net, name: entity.net, edge: entity }
    : { kind: "node", id: entity.id, node: entity };
  return { projected: { ...identity, sourceProjection: true, objectRef } };
}
