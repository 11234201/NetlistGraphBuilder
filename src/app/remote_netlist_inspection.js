import { INSPECTION_ROW_PAGE_SIZE, INSPECTION_TARGET_PAGE_SIZE } from "../ui/objectDetailsPanel.js";
import { inspectGraphNet, readNodeConnections } from "../analysis/graphInspector.js";
import { adapterTrunk, resolveBusSignalIdentity, resolveSharedBusIdentity } from "../domains/netlist/bus_signal_identity.js";
import { findGraphNetEdges, findGraphNodeById, findGraphNodeByName, findGraphSyntheticBusTrunk,
  graphTerminalPorts, isHiddenOutputRange, sameOccurrencePath } from "../domains/netlist/graph_object_refs.js";
import { outputCoverageTooltip, pinConversionLabels } from "../domains/netlist/netlist_pin_presentation.js";
import { hasInspectionEndpoint, parentBinding, resolveProviderInspectionTarget, sameOccurrence, scopeInspectionTargets } from "./inspection_targets.js";
import { checkScope, inspectNetlist, invalid, objectRecord, pageRows, reference, resolveNetlistObject, resolveNetlistSelection } from "./remote_object_queries.js";

// A projection receipt must expire when the drawing is replaced, even if a
// new drawing happens to reuse the same adapter id in the same source revision.
const drawingIds = new WeakMap();
let nextDrawingId = 0;
const staleProjection = () => invalid("STALE_REFERENCE", "Bus inspection no longer matches the current selection");

function checkProjectionScope(view, value) {
  if (!value || typeof value !== "object") return;
  checkScope(value, view);
  if (value.objectRef || value.terminalId || value.signalRange ||
      value.side !== undefined && value.side !== (view.side ? ({ left: "A", right: "B" })[view.side] : null) ||
      value.unitId !== undefined && value.unitId !== view.moduleName ||
      value.moduleName !== undefined && value.moduleName !== view.moduleName ||
      value.rootModuleName !== undefined && value.rootModuleName !== (view.occurrence?.rootModuleName || view.moduleName) ||
      value.occurrencePath !== undefined && !sameOccurrencePath(value.occurrencePath, view.occurrence?.occurrencePath || [])) {
    throw staleProjection();
  }
}

function projectedBusTarget(graph, id, net) {
  const trunk = net && findGraphSyntheticBusTrunk(graph, net);
  if (net && !trunk) {
    const identity = resolveSharedBusIdentity(graph, net);
    return identity && { kind: "net", id, name: net, label: identity.title, identity };
  }
  const node = findGraphNodeById(graph, net ? trunk.busAdapterNodeId : id);
  if (!node?.busAdapter || !net && node.id !== id) return null;
  const edge = adapterTrunk(graph, node);
  if (!edge || trunk && trunk !== edge || edge.net !== node.busAdapter.commonNet ||
      !(edge.source === node.id && edge.sourcePin === node.busAdapter.commonPin ||
        edge.target === node.id && edge.targetPin === node.busAdapter.commonPin)) return null;
  const identity = resolveBusSignalIdentity(graph, edge);
  return net ? { kind: "net", id, name: net, label: edge.label, identity } : { kind: "node", id, node, identity };
}

function currentBusSelection(view, ref) {
  const { graph, selectedRef } = view;
  if (!view.full || view.full.busProjection || !graph?.busProjection || graph.providerSourceRefs || graph.view?.providerTrace ||
      graph.moduleName !== view.moduleName || view.full.moduleName !== view.moduleName ||
      ["cross-hierarchy-path", "hierarchy-overview"].includes(graph.view?.mode)) return null;
  // Compare resolves node ids in the source graph. A wiring node exists only in the drawing.
  const id = view.selected || (view.side && selectedRef?.kind === "wiring" && selectedRef.localId);
  if (typeof id !== "string") return null;
  const net = id.startsWith("net:") ? id.slice(4) : null;
  const key = typeof ref === "string" ? ref : ref?.id ?? ref?.localId ?? ref?.name;
  if (typeof key !== "string" || !key) return null;
  const item = projectedBusTarget(graph, id, net);
  if (!item) return null;
  // A folded declaration need not have an edge of its own. Its copied range
  // can be queried only while this exact projection supplies the evidence.
  const copied = item.identity?.primary && item.identity.copyName &&
    (key === item.identity.copyName || key === "net:" + item.identity.copyName);
  if (key !== id && key !== net && !copied) return null;
  const kind = net ? "net" : "wiring";
  checkProjectionScope(view, selectedRef);
  checkProjectionScope(view, ref);
  if (selectedRef && (selectedRef.kind !== kind || selectedRef.localId !== (net || id))) throw staleProjection();
  if (ref?.kind && ref.kind !== kind && !(ref.kind === "node" && !net) &&
      !(copied && ref.kind === "net" && ref.projectionId === undefined)) throw staleProjection();
  if (!drawingIds.has(graph)) drawingIds.set(graph, ++nextDrawingId);
  const projectionId = drawingIds.get(graph);
  if (ref?.projectionId !== undefined && (ref.projectionId !== projectionId || ref.id !== id ||
      ref.name !== (net || id) || ref.documentId !== view.documentId || ref.sourceRevision !== view.sourceRevision ||
      ref.side === undefined)) throw staleProjection();
  return { ...item, projectionId };
}

function resolveInspectionObject(view, ref) {
  if (ref?.projectionId !== undefined) {
    const item = currentBusSelection(view, ref);
    if (!item) throw invalid("STALE_REFERENCE", "The selected drawing is unavailable");
    return item;
  }
  if (view.graph?.view?.providerTrace) return resolveNetlistSelection(view, ref);
  try {
    const item = resolveNetlistObject(view, ref, { inspectPorts: true });
    // The navigation port falls back to the drawing when the source graph is absent.
    if (item.node?.busAdapter || findGraphSyntheticBusTrunk(view.full, item.name)) throw staleProjection();
    return item;
  } catch (error) {
    if (error.code !== "OBJECT_NOT_FOUND") throw error;
    const projected = currentBusSelection(view, ref);
    if (projected) return projected;
    throw error;
  }
}

function connectionGroup(inspection, group) {
  const {connections = [],hierarchyConnections = [],traversal = []} = inspection;
  const rows = {connections,pins:connections,parent:hierarchyConnections,hierarchy:hierarchyConnections,traversal,
    driver:connections.filter(row => row.pin === "driver"),load:connections.filter(row => row.pin === "load")};
  if (Object.hasOwn(rows,group)) return [rows[group],INSPECTION_ROW_PAGE_SIZE];
  const byDirection = traversal.find(row => row.label.toLowerCase() === group);
  if (byDirection) return [byDirection.immediateTargets,INSPECTION_TARGET_PAGE_SIZE];
  const nested = /^(peers|traversal):(\d+)$/.exec(group);
  const targets = nested && (nested[1] === "peers" ? connections[Number(nested[2])]?.peerTargets : traversal[Number(nested[2])]?.immediateTargets);
  if (targets) return [targets,INSPECTION_TARGET_PAGE_SIZE];
  throw invalid("INVALID_ARGUMENT","Unknown connection group");
}

function inspectionModel(view, item, hierarchyContext) {
  let full = view.full;
  if (item.projectionId) {
    const { primary, copyName } = item.identity || {};
    if (!primary) throw invalid("AMBIGUOUS_OBJECT", "This bus has no single source range");
    const inspection = inspectGraphNet(full, copyName, { displayGraph: view.graph, signalRange: primary });
    return { full, item, inspection };
  }
  if (item.sourceProjection) {
    const snapshot = view.readSourceSnapshot?.(item.node || item.edge);
    if (!snapshot) throw invalid("STALE_REFERENCE", "Source inspection snapshot is no longer current");
    full = snapshot.graph;
    item = { ...item, node: snapshot.node, name: snapshot.netName };
    hierarchyContext = () => snapshot.hierarchyContext;
  }
  const inspection = inspectNetlist({ ...view, full }, item, hierarchyContext);
  return { full, item, inspection };
}

// Re-read only the source adjacency for precise links. In particular,
// proving a pin does not require either traversal cone or the whole panel.
function checkEndpoint(view, origin, target) {
  const inspection = origin?.node && !origin.node.logicalNodeIds?.length ? readNodeConnections(view.full, origin.node) :
    origin && inspectNetlist(view, origin);
  if (!inspection || !hasInspectionEndpoint(inspection, target)) {
    throw invalid("STALE_REFERENCE", "Terminal or range is not connected to this source");
  }
  if (target.kind === "net" && !findGraphNetEdges(view.graph, target.signalRange).length &&
      !isHiddenOutputRange(view.graph, target.signalRange || target.name)) {
    throw invalid("OBJECT_NOT_VISIBLE", "Connected signal range is outside the current view");
  }
  if (target.terminalId) {
    const node = findGraphNodeById(view.graph, target.id);
    // Single may reveal an off-screen cell through the Focused controller.
    if (!(node || !view.side && view.mode === "focused") || node && !graphTerminalPorts(node, target.terminalId).length) {
      throw invalid("OBJECT_NOT_VISIBLE", "Connected terminal is outside the current view");
    }
  }
}

export function resolveInspectionFollow(view, target, hierarchyContext) {
  checkScope(target, view);
  const key = target?.kind === "node" ? target.id : target?.kind === "net" ? target.name : null;
  if (!key || typeof key !== "string") throw invalid("INVALID_ARGUMENT", "Pass a connection target");
  const from = target.origin;
  const origin = from?.objectRef ? resolveNetlistSelection(view, from) : from && resolveNetlistObject(view, from, { inspectPorts: true });
  if (from?.objectRef && !origin.sourceProjection) throw invalid("STALE_REFERENCE", "The source projection is no longer available");
  const object = origin && objectRecord(view, origin);
  if (object && ([from, target].some(value => value.documentId !== object.documentId ||
      value.sourceRevision !== object.sourceRevision || value.side !== object.side) || !sameOccurrence(from, object))) {
    throw invalid("STALE_REFERENCE", "Connection belongs to a different source");
  }
  if (origin?.sourceProjection) {
    const { full, inspection } = inspectionModel(view, origin, hierarchyContext);
    const result = resolveProviderInspectionTarget({ source: object, target, full, inspection,
      displayed: view.graph, accepts: view.acceptsSourceRef });
    if (result.code) throw invalid(result.code, result.message);
    return result;
  }
  if (view.graph?.view?.providerTrace) throw invalid("STALE_REFERENCE", "Pass a current Provider connection");
  const current = { moduleName: view.moduleName, rootModuleName: view.occurrence?.rootModuleName || view.moduleName,
    occurrencePath: view.occurrence?.occurrencePath || [] };
  if (!target.moduleName || sameOccurrence(target, current)) {
    if (target.terminalId !== undefined || target.signalRange !== undefined) checkEndpoint(view, origin, target);
    resolveNetlistObject(view, target);
    return {};
  }
  if (origin) {
    const { inspection } = inspectionModel(view, origin, hierarchyContext);
    const binding = parentBinding(inspection, target);
    if (binding) return { binding };
  }
  throw invalid("STALE_REFERENCE", "Parent connection is not bound to the current source");
}

export function readRemoteInspection(job,view,hierarchyContext) {
  const {name,args,opts} = job;
  const provider = view.graph?.view?.providerTrace;
  const selected = view.selectedRef;
  const selectedPort = !args[0] && !provider && ["port", "output"].includes(selected?.kind) &&
    findGraphNodeByName(view.graph, selected.kind, selected.localId, selected.occurrencePath);
  const selectedWiring = view.side && !provider && selected?.kind === "wiring" && selected;
  const ref = reference(args[0] || (selectedPort?.outputCoverage ? selected : view.selected || selectedWiring));
  const item = resolveInspectionObject(view, ref);
  const object = objectRecord(view,item);
  if (item.projectionId) object.projectionId = item.projectionId;
  const result = { object };
  if (item.identity) {
    // Keep provenance separate from exact connection rows and their page numbering.
    const { segments, ...signal } = item.identity;
    result.signalIdentity = { ...signal, segmentCount: segments.length, segments: segments.slice(0, INSPECTION_ROW_PAGE_SIZE) };
    if (name === "inspect connections" && opts.group === "segments") {
      return { object, group: opts.group, ...pageRows(segments, opts["page-number"], INSPECTION_ROW_PAGE_SIZE) };
    }
  }
  if (name === "inspect copy") {
    if (item.projectionId && !ref?.field) {
      if (!item.identity?.copyName) throw invalid("AMBIGUOUS_OBJECT", "This bus has no single copy name");
      return item.identity.copyName;
    }
    const field = ref?.field || "name";
    if (!["name","id","label"].includes(field)) throw invalid("FIELD_NOT_FOUND","No such object name field");
    return object[field];
  }
  if (name === "inspect tooltip") {
    const positioned = item.node && findGraphNodeById(view.graph, item.id);
    const rendered = item.portKind ? null : view.mount?.querySelector(item.node
      ? `[data-node-id="${CSS.escape(positioned?.id || item.id)}"]` : `[data-net="${CSS.escape(item.name)}"]`);
    const terminal = ref?.pin ?? item.objectRef?.terminalId ?? (!args[0] ? view.selectedRef?.terminalId : undefined);
    if (terminal !== undefined) {
      const portMatch = graphTerminalPorts(positioned, terminal)[0];
      const index = positioned?.ports?.findIndex(port => port === portMatch || port.pin === terminal ||
        port.rawPin === terminal || port.terminalId === terminal);
      if (index === undefined || index < 0) throw invalid("PIN_NOT_FOUND","Pin is unavailable in the active view");
      const port = positioned.ports[index], marker = rendered?.querySelectorAll(".pin-dot,.pin-bubble")[index];
      const tooltip = marker?.querySelector("title")?.textContent;
      const conversion = !tooltip && pinConversionLabels(positioned)?.get(port.pin);
      return {object,pin:port.pin,text:tooltip || [port.pin, conversion || port.direction, port.net].filter(Boolean).join(" · ")};
    }
    return {...result,text:rendered?.querySelector(":scope > title")?.textContent || outputCoverageTooltip(positioned || item) ||
      item.node?.title || object.label};
  }
  const { full, item: inspectItem, inspection: model } = inspectionModel(view, item, hierarchyContext);
  // A page or a single tab can omit the summary that explains an empty
  // selection. Keep the coverage status alongside the known rows.
  if (model?.partial) result.partial = true;
  if (model?.recordBudget) result.recordBudget = { ...model.recordBudget };
  const scope = { documentId: object.documentId, sourceRevision: object.sourceRevision, side: object.side, origin: object,
    ...(item.sourceProjection ? { moduleName: object.moduleName, rootModuleName: object.rootModuleName, occurrencePath: object.occurrencePath } : {}) };
  const inspection = scopeInspectionTargets({ traversal: [], ...model }, scope);
  if (name === "inspect connections") {
    const group = opts.group || "connections";
    const [rows,size] = connectionGroup(inspection,group);
    return {...pageRows(rows,opts["page-number"],size),...result,group};
  }
  const fields = {summary:inspection.summary,properties:inspection.definitionRows || [],attributes:inspection.attributes || [],
    connections:inspection.connections,timing:item.projectionId ? null : (inspectItem.node ? inspectItem.node.timing : full?.netTiming?.[inspectItem.name]) || null,
    source:object,analysis:inspection.traversal};
  if (opts.tab && !Object.hasOwn(fields,opts.tab)) throw invalid("INVALID_ARGUMENT","Unknown inspector tab");
  return {...result,...(inspection.outputCoverage && {outputCoverage:inspection.outputCoverage}),
    ...(opts.tab ? {[opts.tab]:fields[opts.tab]} : {...fields,hierarchyConnections:inspection.hierarchyConnections})};
}
