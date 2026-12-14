import { withInspectorParentBindings } from "../domains/netlist/inspector_parent_bindings.js";
import { createObjectRef, objectRefKey } from "../contracts/object_ref.js";
import { createProviderSourceLookup } from "../domains/netlist/provider_focused_roots.js";
import { getProviderModuleSource, providerProjectionForGraph } from "../domains/netlist/provider_source_registry.js";
import { buildWorkspaceGraph } from "../domains/netlist/netlist_graph_projection.js";
import { findGraphNodeByName } from "../domains/netlist/graph_object_refs.js";

const samePath = (a, b) => JSON.stringify(a || []) === JSON.stringify(b || []);
const sourceRef = node => node?.providerObjectRef || node?.ref?.providerObjectRef;
const sameKind = (a, b) => a === b || a === "port" && ["input", "output"].includes(b) || a === "cell" && b === "pin";
const unavailable = cause => Object.assign(new Error("The projected object has no current source inspection snapshot", { cause }),
  { code: "provider.source-inspection-unavailable" });
const projectionNodes = new WeakMap();

// Match explicit source provenance only. Neither display IDs nor labels prove a
// module/occurrence relationship; in particular, never split a canonical '/'.
export function findProviderSelectionNode(graph, ref) {
  if (!graph?.view?.providerTrace || !ref) return null;
  let cache = projectionNodes.get(graph);
  if (!cache || cache.nodes !== graph.nodes || cache.length !== graph.nodes.length || cache.edges !== graph.edges || cache.edgeLength !== graph.edges?.length) {
    cache = { nodes: graph.nodes, length: graph.nodes.length, edges: graph.edges, edgeLength: graph.edges?.length, refs: new Map() }; projectionNodes.set(graph, cache);
  }
  const key = objectRefKey(ref);
  if (cache.refs.has(key)) return cache.refs.get(key);
  const node = (ref.kind === "net" ? graph.edges || [] : graph.nodes).find(node => {
    const source = sourceRef(node);
    return source && sameKind(source.kind, ref.kind) && source.moduleName === ref.unitId &&
      source.canonicalId === ref.localId && samePath(source.occurrencePath, ref.occurrencePath);
  }) || null;
  if (node) {
    if (cache.refs.size >= 32) cache.refs.delete(cache.refs.keys().next().value);
    cache.refs.set(key, node);
  }
  return node;
}

// The bridge and Inspector share original source lookup. Runtime capabilities
// and cached derivatives remain outside Session/IR and are never serialized.
export function createProviderSourceSnapshotQuery({ readModules, readScope, readDisplayGraph }) {
  const caches = new WeakMap(), proofs = new Map();
  function environment(side) {
    const scope = readScope(side), graph = readDisplayGraph(side);
    if (!scope || !graph?.view?.providerTrace || graph.moduleName !== scope.unitId) return null;
    const modules = readModules(side);
    if (!Array.isArray(modules)) return null;
    let cache = caches.get(modules);
    if (!cache) { cache = { lookup: createProviderSourceLookup(modules), graphs: new Map() }; caches.set(modules, cache); }
    const root = scope.rootModuleName || scope.unitId;
    const projection = providerProjectionForGraph(graph);
    const source = getProviderModuleSource(projection ? modules[0] : cache.lookup(root, scope.occurrencePath || []));
    const binding = graph.view.providerSourceScope;
    if (!source || source.signal.aborted || source.documentId && source.documentId !== scope.documentId ||
        scope.sourceRevision && scope.sourceRevision !== source.info.sourceRevision ||
        !binding || binding.designId !== source.info.designId || binding.sourceRevision !== source.info.sourceRevision ||
        binding.moduleName !== scope.unitId || binding.rootModuleName !== root || !samePath(binding.occurrencePath, scope.occurrencePath) ||
        binding.documentId !== undefined && (binding.documentId !== scope.documentId || binding.documentId !== source.documentId) ||
        source.isCurrent && source.isCurrent() !== true) return null;
    return { source, scope, root, cache, modules, displayed: graph, projection,
      scopeKey: JSON.stringify([scope.documentId, scope.sourceRevision, scope.unitId, root, scope.occurrencePath || [], side]) };
  }
  function resolve(ref, side, env = environment(side)) {
    if (!env || ref?.documentId !== env.scope.documentId ||
        (env.scope.occurrencePath || []).some((part, index) => ref.occurrencePath?.[index] !== part) ||
        !findProviderSelectionNode(env.displayed, ref)) return null;
    const { cache, root, source } = env;
    if (env.projection && source.lazy) {
      // A checked direct ROI proves the identity of a displayed descendant.
      // Only a separately hydrated module can prove all its off-screen peers.
      const displayed = findProviderSelectionNode(env.displayed, ref);
      if (ref.terminalId && !displayed.ref?.pins?.some(pin => pin.pin === ref.terminalId)) return null;
      const module = source.lazy.cache.get({ designId: source.info.designId, revision: source.info.sourceRevision,
        rootModuleName: root, occurrencePath: ref.occurrencePath || [], moduleName: ref.unitId, includeLeafCells: true });
      return { ...env, ref, module };
    }
    const selected = cache.lookup.object(root, ref.occurrencePath || [], ref.kind, ref.localId, ref.terminalId);
    if (selected.module.name !== ref.unitId || selected.module.providerBinding?.designId !== source.info.designId ||
        selected.module.providerBinding?.sourceRevision !== source.info.sourceRevision) return null;
    return { ...selected, ...env, ref };
  }
  function accepts(ref, session, side = null) {
    try {
      const env = environment(side);
      if (!env || ref?.documentId !== env.scope.documentId || session.documentId !== env.scope.documentId || session.unitId !== env.scope.unitId) return false;
      const key = objectRefKey(ref), previous = proofs.get(key);
      // Reusing a proved selection during wheel/viewport publication must not
      // scan the ROI or reconstruct a source graph. Source capabilities and
      // scope still get checked; only exact graph/library identities reuse it.
      if (previous?.displayed === env.displayed && previous.modules === env.modules && previous.source === env.source && previous.scopeKey === env.scopeKey) return true;
      const result = resolve(ref, side, env);
      if (!result) return false;
      if (proofs.size >= 32) proofs.delete(proofs.keys().next().value);
      proofs.set(key, env); return true;
    } catch (error) { if (error?.code === "provider.invalid-endpoint") return false; throw error; }
  }
  function snapshot(node, side = null) {
    const original = sourceRef(node);
    if (!original) return null;
    const scope = readScope(side);
    if (!scope) return null;
    const ref = createObjectRef({ documentId: scope.documentId, unitId: original.moduleName,
      kind: original.kind, localId: original.canonicalId, occurrencePath: original.occurrencePath,
      ...(original.terminalId && { terminalId: original.terminalId }) });
    let result;
    try { result = resolve(ref, side); } catch (cause) { throw unavailable(cause); }
    if (!result?.module || !(original.kind === "net" ? result.displayed.edges : result.displayed.nodes).includes(node)) return null;
    const { cache, root, module, modules } = result, key = JSON.stringify([root, ref.occurrencePath || []]);
    let graph = cache.graphs.get(key);
    if (!graph) {
      graph = buildWorkspaceGraph(module, { moduleLibrary: modules, occurrenceRootModuleName: root, occurrencePath: ref.occurrencePath || [] });
      if (cache.graphs.size >= 4) cache.graphs.delete(cache.graphs.keys().next().value);
      cache.graphs.set(key, graph);
    }
    const selected = ref.kind === "net" ? null : findGraphNodeByName(graph, ref.kind, ref.localId, ref.occurrencePath);
    if (ref.kind !== "net" && !selected) throw unavailable();
    return { ...result, graph, node: selected, ...(ref.kind === "net" ? { netName: ref.localId } : {}),
      hierarchyContext: withInspectorParentBindings({ design: { modules }, currentModule: module,
        rootModuleName: root, occurrencePath: ref.occurrencePath || [] }) };
  }
  return Object.freeze({ accepts, snapshot });
}
