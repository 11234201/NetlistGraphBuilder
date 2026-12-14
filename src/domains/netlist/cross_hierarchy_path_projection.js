import { createObjectRef } from "../../contracts/object_ref.js";

const scopedId = (kind, root, path, localId, terminal) => `cross-path-${kind}:` +
  JSON.stringify([root, path, localId, terminal]);
const compareText = (a, b) => a < b ? -1 : a > b ? 1 : 0;

// A cell and its individual pins can share one drawn node. Keep the requested
// terminal and range even when resolution fails or the drawing is clipped.
function endpointLabel({ ref, signalSpan }, state, rootModuleName) {
  const signal = signalSpan ? state?.reference?.rootDisplayName || state?.reference?.rootName
    : state?.endpoint?.displayName || state?.reference?.displayName;
  const parts = [rootModuleName, ...(ref.occurrencePath || []), state?.cell?.displayName || signal || ref.localId];
  if (ref.terminalId) parts.push(ref.terminalId);
  const label = parts.join("/");
  if (!signalSpan) return label;
  const { left, right } = signalSpan;
  return label + (left === right ? `[${left}]` : `[${left}:${right}]`);
}

export function describeCrossHierarchyState(state, documentId, rootModuleName) {
  const { context, kind, cell, localId, descriptor, endpoint, reference } = state;
  const hierarchyPath = [...context.occurrencePath];
  const objectRef = createObjectRef({
    documentId, unitId: context.moduleName, occurrencePath: hierarchyPath,
    kind: cell?.operatorInfo?.origin === "expression" ? "expression"
      : kind === "pin" || kind === "logic" ? "cell" : kind,
    localId, terminalId: descriptor?.slot
  });
  const label = cell?.displayName || endpoint?.displayName || reference?.displayName || localId;
  return {
    objectRef, hierarchyPath, moduleName: context.moduleName, hierarchyRootModuleName: rootModuleName,
    label: [rootModuleName, ...hierarchyPath, label].join("/"),
    ...(cell ? { cellType: cell.type, source: cell.semantics?.source } : {}),
    ...(descriptor ? { pin: descriptor.slot } : {})
  };
}

export function projectCrossHierarchyPath({
  documentId, rootModuleName, members, arcs, ordered, proof, startRecords, endRecords, automaticRecords,
  connected, searchIncomplete, maximumVisibleNodes
}) {
  const nodes = new Map(), endpoints = new Map(), projectionMap = new Map();
  const explicit = new Set([...startRecords, ...endRecords].flatMap(record => [...record.states.keys()]));
  const path = state => describeCrossHierarchyState(state, documentId, rootModuleName);
  const memberVisible = state => state.kind === "port" || state.kind === "pin" && !state.cell.childModuleName ||
    state.kind !== "logic" && explicit.has(state.id);
  let truncated = false;
  const stageMembership = [...ordered.filter(entry => proof.has(entry.key)), ...ordered.filter(entry => !proof.has(entry.key))];
  for (const { key, state } of stageMembership) {
    if (!memberVisible(state)) continue;
    const leaf = state.kind === "pin" && !state.cell.childModuleName;
    const detail = path(state);
    const id = scopedId(leaf ? "cell" : state.kind, rootModuleName, detail.hierarchyPath, state.localId,
      leaf ? null : state.terminal);
    if (!nodes.has(id) && nodes.size >= maximumVisibleNodes) {
      truncated = true;
      endpoints.set(key, null);
      continue;
    }
    if (!nodes.has(id)) {
      const node = leaf ? makeLeaf(id, state, detail) : makeMarker(id, state, detail);
      nodes.set(id, node);
      projectionMap.set(id, node.objectRef);
    }
    const node = nodes.get(id);
    const terminal = leaf ? state.descriptor.slot : node.kind === "assign" ? null : node.label;
    if (leaf && !Object.hasOwn(node.pinDirections, terminal)) {
      const pin = state.descriptor;
      const role = pin.role ? { role: pin.role, roleSource: pin.roleSource } : {};
      const direction = { direction: pin.direction, source: pin.directionSource || state.cell.semantics?.source || "hierarchy", ...role };
      const port = { pin: terminal, rawPin: pin.rawName, direction: pin.direction, objectRef: detail.objectRef, ...role,
        actualWidth: pin.actualWidth, formalWidth: pin.formalWidth,
        side: pin.direction === "input" ? "left" : "right",
        ...(state.reference?.width > 1 ? { busWidth: state.reference.width } : {}) };
      node.portDescriptors.push(port);
      Object.defineProperty(node.pinDirections, terminal, { value: direction, enumerable: true });
      node.ref.pins.push({ pin: pin.rawName, pinDisplayName: terminal, net: pin.net, netDisplayName: pin.netDisplayName });
      projectionMap.set(scopedId("pin", rootModuleName, detail.hierarchyPath, state.localId, terminal), detail.objectRef);
    }
    endpoints.set(key, { id, sourcePin: terminal ?? "Z", targetPin: terminal ?? "I" });
  }
  const edges = collectWires(members, arcs, endpoints, path, rootModuleName, projectionMap);
  const nodesSorted = [...nodes.values()].sort((a, b) => compareText(a.id, b.id));
  for (const node of nodesSorted) {
    node.portDescriptors?.sort((a, b) => compareText(a.pin, b.pin));
    node.ref.pins?.sort((a, b) => compareText(a.pinDisplayName, b.pinDisplayName));
  }
  // An endpoint can be drawn only as an intermediate terminal, or a
  // proven connection can be clipped by the display budget.
  const displays = new Map();
  for (const [key, visible] of endpoints) {
    if (visible) displays.set(members.get(key).state.id, visible.id);
  }
  const rows = (records, proven) => records.map(({ endpoint, key, states }) => {
    const candidates = [...states.values()];
    const reachable = candidates.some(state => proven.has(state.id));
    const display = candidates.find(state => displays.has(state.id));
    const name = endpointLabel(endpoint, display || candidates[0], rootModuleName);
    return {
      id: key, key, name, label: name, objectRef: endpoint.ref,
      displayId: display && displays.get(display.id), reachable, reachabilityUnknown: !reachable && searchIncomplete,
      distancesAvailable: false, distanceLabel: "To end", min: null, max: null, toTarget: null
    };
  });
  const starts = rows(startRecords.length ? startRecords : automaticRecords, connected.starts);
  const ends = rows(endRecords.length ? endRecords : automaticRecords, connected.ends);
  const cells = nodesSorted.filter(node => node.kind === "cell").length;
  const ports = nodesSorted.filter(node => node.objectRef.kind === "port").length;
  return {
    graph: {
      moduleName: rootModuleName, domainId: "netlist", nodes: nodesSorted, edges, aliases: [],
      stats: { ports, nets: new Set(edges.map(edge => edge.net)).size, cells, assigns: 0 },
      mode: "cross-hierarchy-path", view: { mode: "cross-hierarchy-path" }, hierarchyRootModuleName: rootModuleName
    },
    projectionMap, truncated,
    path: {
      starts, ends, automaticStarts: !startRecords.length, automaticEnds: !endRecords.length,
      levels: new Map(), distancesAvailable: false, unknownDistanceCount: 0,
      nodeIds: new Set(nodesSorted.map(node => node.id)), edgeIds: new Set(edges.map(edge => edge.id))
    }
  };
}

function makeLeaf(id, state, detail) {
  const { cell, context } = state;
  const objectRef = createObjectRef({ ...detail.objectRef, terminalId: undefined });
  const label = cell.displayName;
  const gateKind = cell.semantics?.kind || "blackbox";
  return {
    id, kind: "cell", gateKind, label, title: cell.semantics?.title || (gateKind === "operator" && cell.operatorInfo?.family) || gateKind.toUpperCase(),
    subtitle: detail.hierarchyPath.join("/") || context.moduleName,
    inferenceSource: cell.semantics?.source, operatorInfo: cell.operatorInfo,
    ...(cell.operatorInfo ? { cellClass: cell.operatorInfo.cellClass } : {}),
    ...(cell.semantics?.naming ? { namingInference: cell.semantics.naming } : {}),
    hierarchyPath: detail.hierarchyPath, hierarchyRootModuleName: detail.hierarchyRootModuleName,
    objectRef, pinDirections: {}, portDescriptors: [],
    ref: { instance: cell.instance, instanceDisplayName: label, type: cell.type,
      occurrencePath: detail.hierarchyPath, moduleName: context.moduleName, pins: [] }
  };
}

function makeMarker(id, state, detail) {
  const endpoint = state.endpoint;
  const primary = endpoint && detail.hierarchyPath.length === 0;
  const kind = primary ? endpoint.direction : "assign";
  const label = endpoint?.displayName || state.descriptor?.slot || state.reference?.displayName || state.localId;
  return {
    id, kind, label, title: endpoint ? `PORT ${endpoint.direction.toUpperCase()}` : state.kind === "pin" ? "PORT" : "NET",
    subtitle: detail.hierarchyPath.join("/") || detail.moduleName,
    ...(state.reference?.width > 1 ? { busWidth: state.reference.width } : {}),
    hierarchyPath: detail.hierarchyPath, hierarchyRootModuleName: detail.hierarchyRootModuleName,
    hierarchyBoundary: Boolean(endpoint || state.kind === "pin"), objectRef: detail.objectRef,
    ref: { name: state.localId, direction: endpoint?.direction, occurrencePath: detail.hierarchyPath,
      moduleName: detail.moduleName, terminalId: state.terminal }
  };
}

function collectWires(members, arcs, visible, describe, root, projectionMap) {
  const outgoing = new Map(), edges = new Map();
  for (const arc of arcs.values()) {
    if (arc.relation === "logic") continue;
    if (!outgoing.has(arc.source)) outgoing.set(arc.source, []);
    outgoing.get(arc.source).push(arc.target);
  }
  const pending = [], carried = new Set();
  for (const [key, source] of visible) {
    if (!source) continue;
    const state = members.get(key).state;
    for (const target of outgoing.get(key) || []) {
      // Checkpoint transitions share the same physical terminal.
      if (members.get(target).state.id !== state.id) pending.push({ target, source, first: state });
    }
  }
  for (let cursor = 0; cursor < pending.length; cursor++) {
    const { target, source, first, net: previousNet } = pending[cursor];
    const state = members.get(target).state;
    const net = previousNet || (first.kind === "net" ? first : state.kind === "net" ? state : null);
    if (visible.has(target)) {
      const terminal = visible.get(target);
      if (!terminal || terminal.id === source.id && terminal.targetPin === source.sourcePin) continue;
      const signalState = net || (state.name ? state : first);
      const origin = describe(signalState);
      const identity = scopedId("net", root, origin.hierarchyPath, signalState.name || signalState.localId, null);
      const id = JSON.stringify([source.id, source.sourcePin, terminal.id, terminal.targetPin, identity]);
      if (edges.has(id)) continue;
      const signal = signalState.reference;
      const objectRef = createObjectRef({ ...origin.objectRef, kind: "net",
        localId: signalState.name || signalState.localId, terminalId: undefined });
      edges.set(id, {
        id, source: source.id, target: terminal.id, sourcePin: source.sourcePin, targetPin: terminal.targetPin,
        sourceRole: "source", targetRole: "target", net: identity, label: signal?.displayName || objectRef.localId,
        ...(signal?.width > 1 ? { busWidth: signal.width } : {}), objectRef
      });
      projectionMap.set(id, objectRef);
    } else if (!carried.has(target)) {
      // Each hidden wire state has a single driver in a stage. Multi-driver
      // signals stop at the traversal boundary, before they can merge paths.
      carried.add(target);
      for (const next of outgoing.get(target) || []) pending.push({ target: next, source, first, net });
    }
  }
  return [...edges.values()].sort((a, b) => compareText(a.id, b.id));
}
