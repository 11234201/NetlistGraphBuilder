import { INSPECTION_ROW_PAGE_SIZE, INSPECTION_TARGET_PAGE_SIZE } from "../ui/objectDetailsPanel.js";
import { resolveProviderInspectionTarget, sameEndpoint, sameOccurrence, scopeInspectionTargets } from "./inspection_targets.js";
import { checkScope, inspectNetlist, invalid, objectRecord, pageRows, reference, resolveNetlistObject, resolveNetlistSelection } from "./remote_object_queries.js";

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

export function resolveInspectionFollow(view, target, hierarchyContext) {
  checkScope(target, view);
  const key = target?.kind === "node" ? target.id : target?.kind === "net" ? target.name : null;
  if (!key || typeof key !== "string") throw invalid("INVALID_ARGUMENT", "Pass a connection target");
  const from = target.origin;
  const origin = from?.objectRef ? resolveNetlistSelection(view, from) : from && resolveNetlistObject(view, from);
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
  const current = { moduleName: view.moduleName, rootModuleName: view.occurrence?.rootModuleName || view.moduleName,
    occurrencePath: view.occurrence?.occurrencePath || [] };
  if (!target.moduleName || sameOccurrence(target, current)) {
    resolveNetlistObject(view, target);
    return { parent: false };
  }
  if (origin) {
    const { inspection } = inspectionModel(view, origin, hierarchyContext);
    const row = inspection.hierarchyConnections.find(row => sameEndpoint(row.target, target) && sameOccurrence(row.target, target));
    if (row) return { parent: true, binding: row.target };
  }
  throw invalid("STALE_REFERENCE", "Parent connection is not bound to the current source");
}

export function readRemoteInspection(job,view,hierarchyContext) {
  const {name,args,opts} = job;
  const ref = reference(args[0] || view.selected);
  const item = view.graph?.view?.providerTrace ? resolveNetlistSelection(view,ref) : resolveNetlistObject(view,ref);
  const object = objectRecord(view,item);
  if (name === "inspect copy") {
    const field = ref?.field || "name";
    if (!["name","id","label"].includes(field)) throw invalid("FIELD_NOT_FOUND","No such object name field");
    return object[field];
  }
  if (name === "inspect tooltip") {
    const selector = item.node ? `[data-node-id="${CSS.escape(item.id)}"]` : `[data-net="${CSS.escape(item.name)}"]`;
    const rendered = view.mount?.querySelector(selector);
    const terminal = ref?.pin ?? item.objectRef?.terminalId;
    if (terminal !== undefined) {
      const positioned = view.graph?.nodes.find(n => n.id === item.id);
      const index = positioned?.ports?.findIndex(port => port.pin === terminal || port.rawPin === terminal || port.terminalId === terminal);
      if (index === undefined || index < 0) throw invalid("PIN_NOT_FOUND","Pin is unavailable in the active view");
      const port = positioned.ports[index], marker = rendered?.querySelectorAll(".pin-dot,.pin-bubble")[index];
      const tooltip = marker?.querySelector("title")?.textContent;
      return {object,pin:port.pin,text:tooltip || [port.pin,port.direction,port.net].filter(Boolean).join(" · ")};
    }
    return {object,text:rendered?.querySelector(":scope > title")?.textContent || item.node?.title || object.label};
  }
  const { full, item: inspectItem, inspection: model } = inspectionModel(view, item, hierarchyContext);
  const scope = { documentId: object.documentId, sourceRevision: object.sourceRevision, side: object.side, origin: object,
    ...(item.sourceProjection ? { moduleName: object.moduleName, rootModuleName: object.rootModuleName, occurrencePath: object.occurrencePath } : {}) };
  const inspection = scopeInspectionTargets({ traversal: [], ...model }, scope);
  if (name === "inspect connections") {
    const group = opts.group || "connections";
    const [rows,size] = connectionGroup(inspection,group);
    return {...pageRows(rows,opts["page-number"],size),object,group};
  }
  const fields = {summary:inspection.summary,properties:inspection.definitionRows || [],attributes:inspection.attributes || [],
    connections:inspection.connections,timing:(inspectItem.node ? inspectItem.node.timing : full?.netTiming?.[inspectItem.name]) || null,
    source:object,analysis:inspection.traversal};
  if (opts.tab && !Object.hasOwn(fields,opts.tab)) throw invalid("INVALID_ARGUMENT","Unknown inspector tab");
  return {object,...(opts.tab ? {[opts.tab]:fields[opts.tab]} : {...fields,hierarchyConnections:inspection.hierarchyConnections})};
}
