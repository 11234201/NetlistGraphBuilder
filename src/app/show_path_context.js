import { findSearchTargetNode } from "./searchLocatePolicy.js";
import { netPathKey } from "../domains/netlist/show_path.js";
import { normalizeShowPath } from "../contracts/show_path.js";
import { pathLookupFor } from "./show_path_lookup.js";
import { aigPathLookupFor } from "./aig_path_lookup.js";
import { aigEndpointKey } from "../domains/aig/path_endpoints.js";
import { aigBindingFor } from "../contracts/aig_identity.js";
import { aigEmptyView } from "../domains/aig/empty_view.js";
import { createCrossHierarchyEndpointPicker, crossHierarchyEndpointKey, readCrossHierarchyPathQuery } from "./cross_hierarchy_path_workspace.js";

export function createSavedPathValidator(readOptions, readPathIndex, buildFullGraph) {
  return (value, module, occurrence, graphOverrides, connectionMode, document) => {
    const query = normalizeShowPath(value);
    if (!query) return;
    const { documentId, ...options } = readOptions(document);
    const full = buildFullGraph({ ...options, module,
      graphOverrides: graphOverrides === undefined ? options.graphOverrides : graphOverrides, connectionMode,
      occurrenceRootModuleName: occurrence?.rootModuleName, occurrencePath: occurrence?.occurrencePath });
    if (query.acrossHierarchy) {
      readCrossHierarchyPathQuery(full, query, { documentId, unitId: module.name,
        rootModuleName: occurrence?.rootModuleName, occurrencePath: occurrence?.occurrencePath });
      return;
    }
    readPathIndex(full).query({ ...query, enabled: true });
  };
}

const views = new WeakMap();
const displayCuts = new WeakMap();
export function pathDisplayBoundaries(graph) {
  if (!displayCuts.has(graph)) displayCuts.set(graph, graph.nodes.filter((n) =>
    n.kind === "boundary" || n.kind === "focus-input" || n.kind === "focus-output").map((n) => ({
      id: n.id, displayId: n.id, label: n.label, description: n.description || n.subtitle, reachable: true,
      ...(n.cutReason && { cutReason: n.cutReason })
    })));
  return displayCuts.get(graph);
}
export function visibleNodes(graph) {
  let nodes = views.get(graph);
  if (!nodes) { nodes = new Map(graph.nodes.map((n) => [n.id, n])); views.set(graph, nodes); }
  return nodes;
}

export function netlistPathContext({ document, design, session, side, graph, full, occurrence, rootModuleName, timingPaths, timingUnit,
  selectedKey, locate, render, commit, remember, feature }) {
  if (!graph || !full || !session || graph.moduleName !== session.unitId || !document) return null;
  const diagnostic = { documentId: document.documentId, documentRevision: document.sourceRevision, moduleName: session.unitId,
    occurrencePath: occurrence, sessionId: session.sessionId, side, viewMode: session.viewMode };
  const scope = JSON.stringify([document.documentId, document.sourceRevision, session.sessionId, session.unitId, rootModuleName, occurrence]);
  const hierarchy = design && createCrossHierarchyEndpointPicker(design, document.documentId, rootModuleName || session.unitId);
  const lookup = pathLookupFor({ full, design, scope, path: graph.path, documentId: document.documentId,
    rootModuleName: rootModuleName || session.unitId });
  return { scope, diagnostic, graph, side, selectedKey, query: session.showPath, path: graph.path, label: session.unitId,
    hierarchy, timingPaths, timingUnit, rootModuleName: rootModuleName || session.unitId, lookup,
    resolveSelectedKey() {
      if (session.selectedObjectRef?.kind === "cross-path") {
        const node = visibleNodes(graph).get(session.selectedObjectRef.localId);
        return node?.objectRef ? crossHierarchyEndpointKey(node.objectRef) : null;
      }
      if (!session.selectedObjectRef) return selectedKey;
      if (lookup) return lookup({ kind: "ref", ref: session.selectedObjectRef });
      return feature.pathIndex(full).resolveEndpoint?.(session.selectedObjectRef) || null;
    },
    index: () => feature.pathIndex(full), locate,
    get boundaries() { return pathDisplayBoundaries(graph); },
    visible: (id) => visibleNodes(graph).has(id),
    get notes() {
      if (graph.view?.mode === "cross-hierarchy-path") return [];
      const roots = session.focusedRootRefs.filter((ref) => {
        if (ref.kind === "net") {
          if (graph.path.nets?.has(ref.localId)) return false;
          const index = feature.pathIndex(full), key = index.resolveEndpoint?.(ref) || netPathKey(ref.localId);
          return !index.endpoints.get(key)?.starts.some((id) => graph.path.levels.has(id));
        }
        const node = findSearchTargetNode({ kind: ["input", "output"].includes(ref.kind) ? "port" : ref.kind,
          direction: ref.kind, name: ref.localId }, full);
        return node && !graph.path.nodeIds.has(node.id);
      });
      return [...(roots.length ? ["Roots outside Show Path: " + roots.map((r) => r.localId).join(", ")] : []),
        ...(graph.view?.truncated ? ["Focused budget reached"] : []),
        ...(!graph.nodes.length && graph.path?.nodeIds.size ? ["No visible roots. Choose Whole or change Focused roots."] : [])];
    },
    searchKey(result) {
      if (result.moduleName !== session.unitId) return null;
      const target = result.target;
      if (lookup) return lookup({ kind: "ref", ref: { ...target, localId: target?.name } });
      const index = feature.pathIndex(full);
      if (index.resolveEndpoint) return index.resolveEndpoint({ ...target, localId: target?.name });
      return result.target?.kind === "net" ? netPathKey(result.target.name) : findSearchTargetNode(result.target, full)?.id;
    },
    apply(candidate, signal, pathCurrent) {
      return new Promise((resolve, reject) => {
        const done = () => { remember(); resolve(true); };
        render({ pathCandidate: side ? { [side]: candidate } : candidate, signal, pathCurrent,
          commitPath: () => commit(candidate), onRendered: done, onCommitted: done, onCancelled: () => resolve(false), onFailed: reject });
      });
    }
  };
}

export function aigPathContext(ws, session, select, apply, selectedMapping) {
  const model = ws.document.model.model;
  const lookup = aigPathLookupFor(ws);
  const selected = session.selectedObjectRef?.localId;
  return { scope: ws.document.documentId, label: ws.document.model.name, query: session.showPath, ownsPathActivity: true,
    lookup, exportBlocked: aigEmptyView(ws)?.message,
    endpointId(key) {
      if (ws.query.nodeById.has(key)) return key;
      try { return JSON.parse(key)[0]; } catch { return null; }
    },
    graph: ws.displayModel, path: ws.path, selectedKey: ws.query.nodeById.has(selected) ? selected : null,
    resolveSelectedKey() {
      const node = ws.query.nodeById.get(selected);
      if (!node) return null;
      if (selectedMapping?.nodeId !== selected) return selected;
      const mapping = aigBindingFor(node, selectedMapping);
      return mapping ? aigEndpointKey(node, mapping) : selected;
    },
    notes: [...(ws.outsideRoots.length ? ["Roots outside Show Path: " + ws.outsideRoots.join(", ")] : []),
      ...(ws.truncated ? ["Focused budget reached"] : [])],
    diagnostic: { documentId: ws.document.documentId, documentRevision: ws.document.sourceRevision,
      sessionId: session.sessionId, viewScopeId: ws.analysisScopeLabel },
    get boundaries() { return pathDisplayBoundaries(ws.displayModel); },
    index: () => ws.feature.pathIndex(model), visible: (id) => ws.positionedNodes.has(id),
    locate(id, row) {
      const endpoint = row?.key && ws.feature.pathIndex(model).endpoints.get(row.key);
      const ref = endpoint?.displayId === id && endpoint.binding;
      return select(id, true, { mapping: ref ? { ...ref, nodeId: id } : undefined });
    },
    searchKey(result) {
      const bindings = (result.bindings || []).map(ref => aigEndpointKey(result, ref));
      if (bindings.length > 1) return null;
      if (bindings.length && lookup) return lookup({ kind: "resolve", names: bindings }).then(keys => keys[0]);
      return bindings.length && ws.feature.pathIndex(model).endpoints.has(bindings[0]) ? bindings[0] : result.id;
    },
    apply
  };
}
