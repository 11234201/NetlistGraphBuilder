import { normalizeProviderResult, ProviderDtoError } from "../contracts/data_provider.js";
import { PROVIDER_HIERARCHY_POLICY } from "./provider_hierarchy.js";
import { captureProviderWorkspaceFailure } from "./provider_workspace.js";

const check = (signal, source) => {
  if (signal?.aborted || source.signal?.aborted || source.isCurrent?.() === false)
    throw Object.assign(new Error("Provider load was superseded"), { name: "AbortError" });
};

export function useLazyProvider(info, capabilities) {
  const names = capabilities.capabilities;
  return names.includes("lazyModuleGraph") || info.moduleCount > 64 && names.includes("hierarchy");
}

// Bootstrap only the visible directory. All omitted descendants are fetched
// through the same revision-scoped hierarchy controller as subsequent pages.
export async function loadProviderSkeleton({ client, info, capabilities, toDocument, label, options, refreshView }) {
  if (info.topModules.length > PROVIDER_HIERARCHY_POLICY.maximumNodes)
    throw new ProviderDtoError("$.result.topModules", "hierarchy root budget exceeded");
  const root = info.topModules[0];
  const result = await client.request("design.getHierarchy", {
    designId: info.designId, revision: info.sourceRevision, rootModuleName: root,
    parentOccurrencePath: [], depth: 1, limit: PROVIDER_HIERARCHY_POLICY.pageSize, cursor: null
  }, options);
  check(options.signal, options);
  const page = normalizeProviderResult("design.getHierarchy", result);
  if (page.designId !== info.designId || page.sourceRevision !== info.sourceRevision || page.rootModuleName !== root ||
      page.nodes.length > PROVIDER_HIERARCHY_POLICY.pageSize ||
      page.nodes.some(node => node.canonicalPath.length !== 1 || node.canonicalPath[0] !== node.canonicalId))
    throw new ProviderDtoError("$.result.nodes", "directory page does not match the requested root");
  const document = toDocument(info, [], { name: label, skeleton: page, refreshModule: refreshView?.moduleName });
  return { document, label, capabilities, info, skeleton: page };
}

export async function hydrateProviderModule({ source, scope, includeLeafCells, signal, context, toModule }) {
  const params = { ...scope, includeLeafCells };
  const details = { ...context, operation: "provider.hydrate", includeLeafCells };
  try {
    check(signal, source);
    if (source.info && (scope.designId !== source.info.designId || scope.revision !== source.info.sourceRevision))
      throw new ProviderDtoError("$.params", "module belongs to a different source revision");
    const cached = source.lazy.cache.get(params);
    if (cached) return cached;
    const dto = await source.client.request("design.getModuleGraph", params,
      { signal, context: details, isCurrent: source.isCurrent });
    check(signal, source);
    if (dto.designId !== scope.designId || dto.sourceRevision !== scope.revision ||
        dto.canonicalId !== scope.moduleName || dto.rootModuleName !== scope.rootModuleName ||
        JSON.stringify(dto.occurrencePath) !== JSON.stringify(scope.occurrencePath))
      throw new ProviderDtoError("$.result", "hydrated module does not match the requested scope");
    const module = toModule(dto);
    check(signal, source);
    source.lazy.cache.set(params, module, source.lazy.currentModule?.());
    return module;
  } catch (error) {
    check(signal, source);
    throw captureProviderWorkspaceFailure(error, details);
  }
}

// Plain shell targets can provide a canonical occurrence but no module name.
// Ask only for its parent's immediate children. A partial page is never proof
// of a missing object, and an opaque cursor cannot cause an unbounded loop.
export async function resolveProviderOccurrence({ source, rootModuleName, occurrencePath, signal, context, wasReported }) {
  const { designId, sourceRevision } = source.info;
  const details = { ...context, documentId: source.documentId, designId, documentRevision: sourceRevision,
    rootModuleName, occurrencePath };
  const { maximumNodes, pageSize } = PROVIDER_HIERARCHY_POLICY;
  const parent = occurrencePath.slice(0, -1), serial = JSON.stringify(occurrencePath);
  const cursors = new Set(), children = new Set();
  let cursor = null;
  try {
    for (let i = 0; i < maximumNodes; i += pageSize) {
      check(signal, source);
      cursors.add(cursor);
      const page = normalizeProviderResult("design.getHierarchy", await source.client.request("design.getHierarchy", {
        designId, revision: sourceRevision, rootModuleName, parentOccurrencePath: parent, depth: 1, limit: pageSize, cursor
      }, { signal, context: details, isCurrent: source.isCurrent }));
      check(signal, source);
      if (page.designId !== designId || page.sourceRevision !== sourceRevision || page.rootModuleName !== rootModuleName ||
          page.nodes.length > pageSize || page.nextCursor !== null && (!page.nodes.length || cursors.has(page.nextCursor)))
        throw new ProviderDtoError("$.result", "invalid occurrence directory page");
      for (const { canonicalPath, canonicalId } of page.nodes) {
        if (canonicalPath.length !== parent.length + 1 || canonicalPath.at(-1) !== canonicalId ||
            parent.some((id, i) => canonicalPath[i] !== id) || children.has(canonicalId))
          throw new ProviderDtoError("$.result.nodes", "directory page contains an unrelated or repeated child");
        children.add(canonicalId);
      }
      const row = page.nodes.find(node => JSON.stringify(node.canonicalPath) === serial);
      if (row && row.canonicalId === occurrencePath.at(-1)) return row.moduleName;
      if (!page.truncated) throw Object.assign(new Error("Provider occurrence does not exist"), { code: "OBJECT_NOT_FOUND" });
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }
    throw Object.assign(new Error("Provider occurrence directory is partial"), { code: "provider.budget-exceeded" });
  } catch (error) {
    check(signal, source);
    if (error?.name !== "AbortError" && error?.code !== "CANCELLED" && !wasReported(error)) {
      try { source.lazy.logProcess?.("error", "navigation", "Could not resolve Provider occurrence", {
        ...details, operation: details.deferred ? "workbench.intent" : "provider.hierarchy",
        code: error.code || "provider.hierarchy-failed", error }, { onlyIfUnreported: true }); }
      catch { /* Preserve the original query failure. */ }
    }
    throw error;
  }
}
