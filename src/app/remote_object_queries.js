import { inspectGraphNode, inspectGraphNet, inspectGraphPortGroup } from "../analysis/graphInspector.js";
import { getCompareNodeName } from "../domains/netlist/compare_objects.js";
import { findExpressionNode, isExpressionNode } from "../domains/netlist/expression_objects.js";
import { findGraphPhysicalNetEdges, resolveGraphSignalRange, sameOccurrencePath } from "../domains/netlist/graph_object_refs.js";
import { createObjectRef } from "../contracts/object_ref.js";
import { findProviderSelectionNode } from "./provider_source_snapshot.js";

export function invalid(code, message, details) {
  return Object.assign(new Error(message), {code, ...details});
}
export function number(value, label) {
  if (value === "" || !Number.isFinite(Number(value))) throw invalid("INVALID_ARGUMENT", "Expected a finite " + label);
  return Number(value);
}
export function reference(value) {
  if (typeof value !== "string" || !value.startsWith("{")) return value;
  try { return JSON.parse(value); } catch { return value; }
}
export function checkScope(ref, view) {
  if (!ref || typeof ref !== "object") return;
  if (ref.documentId && ref.documentId !== view.documentId || ref.graphId && ref.graphId !== view.graphId ||
      ref.sourceRevision != null && ref.sourceRevision !== view.sourceRevision ||
      ref.documentRevision != null && ref.documentRevision !== view.sourceRevision ||
      ref.side && ref.side !== ({left:"A", right:"B"})[view.side])
    throw invalid("STALE_REFERENCE", "Object reference belongs to another workspace");
}
export function resolveNetlistObject(view, value, { inspectPorts = false, selectPorts = false } = {}) {
  const ref = reference(value);
  checkScope(ref, view);
  const object = ref?.objectRef || ref;
  checkScope(object, view);
  if (object?.unitId && object.unitId !== view.moduleName || object?.moduleName && object.moduleName !== view.moduleName ||
      object?.rootModuleName && view.occurrence?.rootModuleName && object.rootModuleName !== view.occurrence.rootModuleName ||
      Array.isArray(object?.occurrencePath) && JSON.stringify(object.occurrencePath) !== JSON.stringify(view.occurrence?.occurrencePath || []))
    throw invalid("STALE_REFERENCE", "Object reference belongs to another module occurrence");
  const key = typeof object === "string" ? object : object?.localId || object?.id || object?.name;
  const graph = view.full;
  if (typeof key !== "string" || !key || !graph) throw invalid("OBJECT_NOT_FOUND", "Select an object in the current design");
  const kind = object?.kind;
  // localId and name identify the user object, even if the literal name
  // looks like a graph ID. Only an ID (or a legacy string) has a prefix.
  const named = Boolean(object?.localId || !object?.id && object?.name);
  if (kind === "expression") {
    const direct = graph.nodes.find(node => node.id === key && isExpressionNode(node));
    const node = direct || findExpressionNode(graph, { kind, localId: key, occurrencePath: object.occurrencePath });
    if (node) return { kind: "node", id: node.id, node };
    throw invalid("OBJECT_NOT_FOUND", "Expression is unavailable in this module");
  }
  const prefixedNet = !named && key.startsWith("net:");
  const targetNet = kind === "net" || prefixedNet;
  const net = prefixedNet ? key.slice(4) : key;
  if (!targetNet) {
    const exact = !named && graph.nodes.find(node => node.id === key);
    if (exact && (!kind || kind === "node" || kind === exact.kind || kind === "port" && ["input","output"].includes(exact.kind)))
      return {kind:"node", id:exact.id, node:exact};
    const nodes = graph.nodes.filter(node => (!kind || kind === "node" || kind === node.kind || kind === "port" && ["input","output"].includes(node.kind))
      && (getCompareNodeName(node) === key || !named && node.label === key));
    if (nodes.length === 1) return {kind:"node", id:nodes[0].id, node:nodes[0]};
    if (nodes.length > 1) throw invalid("AMBIGUOUS_OBJECT", "Use a canonical object ID", {candidates:nodes.map(node => node.id)});
    // A selected bus has a display id but no equivalent node in the full
    // graph. Never substitute one arbitrary source bit for the declaration.
    if ((inspectPorts || selectPorts) && (!kind || ["port", "output", "node"].includes(kind))) {
      const byName = inspectPorts && (kind === "port" || kind === "output");
      const port = view.graph?.nodes.find(node => node.outputCoverage && (
        node.logicalNodeIds?.length && node.id === key || byName && (node.ref.parentName || node.ref.name) === key));
      if (port?.logicalNodeIds?.length) return { kind: "node", id: port.id, node: port };
      if (port) return { kind: "port", id: key, name: key, label: port.ref.rootDisplayName || key,
        portKind: port.kind, outputCoverage: port.outputCoverage };
    }
  }
  if ((!kind || kind === "net") && (findGraphPhysicalNetEdges(graph, net).length || graph.unroutedNets?.includes(net)))
    return {kind:"net",id:"net:" + net,name:net};
  throw invalid("OBJECT_NOT_FOUND", "Object is unavailable in this module");
}

// Projected selections have their own canvas IDs. Keep this lookup scoped to
// selection so operations on source objects cannot mistake them for roots.
export function resolveNetlistSelection(view, value) {
  const ref = reference(value);
  checkScope(ref, view);
  const provider = resolveProviderSelection(view, ref);
  if (provider) return provider;
  const id = typeof ref === "string" ? ref : ref?.id;
  const graph = view.graph, mode = graph?.view?.mode;
  if (typeof id === "string" && (mode === "cross-hierarchy-path" || mode === "hierarchy-overview")) {
    const node = mode === "cross-hierarchy-path" ? graph.nodes.find(item => item.id === id && item.objectRef) : null;
    const edge = id.startsWith("net:") ? graph.edges.find(item =>
      "net:" + item.net === id && (item.objectRef || item.overviewSummary)) : null;
    const objectRef = node?.objectRef || edge?.objectRef;
    if (node || edge) {
      checkScope(ref?.objectRef, view);
      const expectedPath = objectRef ? objectRef.occurrencePath || [] : view.occurrence?.occurrencePath || [];
      const root = graph.hierarchyRootModuleName || view.occurrence?.rootModuleName;
      const kind = objectRef?.kind || "net";
      if (ref?.kind && ref.kind !== kind && !(node && ref.kind === "node")) {
        throw invalid("OBJECT_NOT_FOUND", "Projected selection has a different object type");
      }
      if (ref?.moduleName && ref.moduleName !== (objectRef?.unitId || view.moduleName) ||
          ref?.rootModuleName && ref.rootModuleName !== root ||
          ref?.occurrencePath && !sameOccurrencePath(ref.occurrencePath, expectedPath) ||
          ref?.objectRef && (!objectRef || !sameProjectedObject(ref.objectRef, objectRef))) {
        throw invalid("STALE_REFERENCE", "Projected selection belongs to another occurrence");
      }
      return { kind: node ? "node" : "net", id, node, name: edge?.net,
        label: edge?.label, displayProjection: true, objectRef, root };
    }
  }
  return resolveNetlistObject(view, value, { selectPorts: true });
}

// Only selection/read-only inspection consume this proven display-to-source
// mapping. Ordinary source-object, Focus and editing queries remain strict.
function resolveProviderSelection(view, ref) {
  const graph = view.graph;
  if (!graph?.view?.providerTrace || !view.acceptsSourceRef || !view.sourceRefForObject) return null;
  const object = ref?.objectRef || ref;
  checkScope(object, view);
  const id = typeof ref === "string" ? ref : ref?.id;
  let requested;
  if (object && typeof object === "object" && object.unitId && object.localId) {
    try { requested = createObjectRef({ ...object, documentId: object.documentId || view.documentId }); }
    catch { throw invalid("INVALID_ARGUMENT", "Expected a complete source ObjectRef"); }
  }
  const entity = id ? id.startsWith("net:") ? graph.edges?.find(edge => "net:" + edge.net === id && edge.providerObjectRef)
    : graph.nodes?.find(node => node.id === id && (node.providerObjectRef || node.ref?.providerObjectRef))
    : requested && findProviderSelectionNode(graph, requested);
  if (!entity) return null;
  const original = view.sourceRefForObject(entity);
  const typed = requested?.terminalId ? createObjectRef({ ...original, terminalId: requested.terminalId }) : original;
  if (!typed || !view.acceptsSourceRef(typed)) throw invalid("STALE_REFERENCE", "Source reference has no current display provenance");
  const root = view.readNetlistScope?.().rootModuleName || view.occurrence?.rootModuleName || view.moduleName;
  if (requested && !sameProjectedObject(requested, typed) ||
      ref?.moduleName && ref.moduleName !== typed.unitId || ref?.rootModuleName && ref.rootModuleName !== root ||
      ref?.occurrencePath && !sameOccurrencePath(ref.occurrencePath, typed.occurrencePath || []) ||
      ref?.kind && ref.kind !== typed.kind && !(typed.kind === "port" && ["input", "output"].includes(ref.kind)) && ref.kind !== "node")
    throw invalid("STALE_REFERENCE", "Source reference belongs to another object or occurrence");
  const net = typed.kind === "net";
  return { kind: net ? "net" : "node", id: net ? "net:" + entity.net : entity.id,
    ...(net ? { edge: entity, name: entity.net, label: entity.label } : { node: entity }),
    sourceProjection: true, displayProjection: true, objectRef: typed, root };
}

function sameProjectedObject(value, expected) {
  return ["documentId", "unitId", "kind", "localId", "terminalId"].every(key => value[key] === expected[key]) &&
    sameOccurrencePath(value.occurrencePath || [], expected.occurrencePath || []);
}

export function objectRecord(view, item) {
  if (!item) return null;
  const { node, objectRef } = item;
  return {id:item.id, kind:objectRef?.kind || item.portKind || (isExpressionNode(node) ? "expression" : node?.kind || "net"),
    name:objectRef?.localId || (node ? getCompareNodeName(node) : item.name),
    label:node?.label || item.label || item.name, moduleName:objectRef?.unitId || view.moduleName,
    rootModuleName:item.root || view.occurrence?.rootModuleName,
    occurrencePath:objectRef ? objectRef.occurrencePath || [] : view.occurrence?.occurrencePath || [],
    documentId:view.documentId, sourceRevision:view.sourceRevision, side:view.side ? ({left:"A",right:"B"})[view.side] : null,
    ...(objectRef && { objectRef })};
}

export function inspectNetlist(view, item, hierarchyContext) {
  const options = {hierarchyContext:hierarchyContext?.(view.side ?? null), displayGraph: view.graph};
  if (item.portKind) return inspectGraphPortGroup(view.full, item.name, item.portKind, {
    ...options, occurrencePath: view.occurrence?.occurrencePath
  });
  if (item.node) return inspectGraphNode(view.full, item.node, options);
  const logicalNet = view.full?.edges.some(edge => edge.net === item.name);
  return inspectGraphNet(view.full, item.name, { ...options,
    signalRange: logicalNet ? null : resolveGraphSignalRange(view.full, item.name) });
}
export function pageRows(rows, page = "1", limit = 100) {
  const number = Number(page);
  if (!Number.isSafeInteger(number) || number < 1) throw invalid("INVALID_ARGUMENT", "Invalid page number");
  return {items:rows.slice((number - 1) * limit, number * limit), total:rows.length, page:number, pageSize:limit};
}

export function hierarchyRows(roots) {
  const rows = [];
  function visit(node, parent) {
    const occurrencePath = node.canonicalOccurrencePath;
    const id = JSON.stringify([node.rootModuleName, ...occurrencePath]);
    rows.push({id, parent, rootModuleName:node.rootModuleName, moduleName:node.moduleName, instanceName:node.instanceName,
      label:node.moduleLabel, occurrencePath, displayPath:node.occurrencePath, cycle:node.cycle, truncated:node.truncated});
    for (const child of node.children) visit(child, id);
  }
  for (const root of roots) visit(root, null);
  return rows;
}
