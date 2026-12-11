import { PROVIDER_IMPORT_POLICY } from "./provider_document_loader.js";
import { ProviderDtoError, normalizeProviderResult } from "../contracts/data_provider.js";
import { normalizeSnapshotScope } from "../contracts/provider_snapshot.js";

// Historical metadata is supplied by the negotiated revision catalogue. Never
// relabel today's getInfo response as an older snapshot, or install partial IR.
export async function loadProviderSnapshot({ client, info, scope: input, toDocument, documentId,
  signal, isCurrent = () => true, context }) {
  const scope = normalizeSnapshotScope(input);
  info = normalizeProviderResult("design.getInfo", info);
  if (typeof documentId !== "string" || !documentId)
    throw new ProviderDtoError("$.snapshot.documentId", "a separate snapshot document identity is required");
  if (info.designId !== scope.designId || info.sourceRevision !== scope.sourceRevision)
    throw new ProviderDtoError("$.snapshot.info", "historical metadata does not match the requested snapshot");
  const options = { signal, isCurrent, context };
  const maximumModules = Math.min(info.moduleCount, PROVIDER_IMPORT_POLICY.maximumModules);
  const queue = [scope.rootModuleName], queued = new Set(queue), modules = [];
  const budget = { objects: 0, values: 0, characters: 0 };
  function current() {
    if (signal?.aborted || !isCurrent()) throw Object.assign(new Error("Snapshot load cancelled"), { name: "AbortError", code: "CANCELLED" });
  }
  function account(value) {
    if (++budget.values > PROVIDER_IMPORT_POLICY.maximumValues) throw new ProviderDtoError("$.snapshot.modules", "snapshot value budget exceeded");
    if (typeof value === "string") budget.characters += value.length;
    if (value && typeof value === "object") {
      if (!Array.isArray(value) && ++budget.objects > PROVIDER_IMPORT_POLICY.maximumObjects)
        throw new ProviderDtoError("$.snapshot.modules", "snapshot object budget exceeded");
      for (const [key, child] of Object.entries(value)) { budget.characters += key.length; account(child); }
    }
    if (budget.characters > PROVIDER_IMPORT_POLICY.maximumCharacters)
      throw new ProviderDtoError("$.snapshot.modules", "snapshot text budget exceeded");
  }
  for (let cursor = 0; cursor < queue.length; cursor++) {
    current();
    if (cursor >= maximumModules) throw new ProviderDtoError("$.snapshot.modules", "snapshot module budget exceeded");
    const dto = await client.request("design.getModuleGraph", { designId: scope.designId, revision: scope.sourceRevision,
      moduleName: queue[cursor], occurrencePath: [], includeLeafCells: true }, options);
    current();
    account(dto); modules.push(dto);
    for (const child of dto.cells.filter(cell => cell.isHinst).map(cell => cell.moduleName).sort()) if (!queued.has(child)) {
      if (queued.size >= maximumModules) throw new ProviderDtoError("$.snapshot.modules", "snapshot module budget exceeded");
      queued.add(child); queue.push(child);
    }
  }
  current();
  const byName = new Map(modules.map(module => [module.canonicalId, module]));
  let module = byName.get(scope.rootModuleName);
  for (const instance of scope.occurrencePath) {
    const cell = module?.cells.find(cell => cell.canonicalId === instance && cell.isHinst);
    module = cell && byName.get(cell.moduleName);
    if (!module) throw new ProviderDtoError("$.snapshot.occurrencePath", "snapshot occurrence is unavailable");
  }
  if (module?.canonicalId !== scope.moduleName)
    throw new ProviderDtoError("$.snapshot.moduleName", "snapshot occurrence does not resolve to the requested module");
  const document = toDocument(info, modules, { documentId, name: `${scope.designId} · rev ${scope.sourceRevision}` });
  current();
  return { document, scope };
}
