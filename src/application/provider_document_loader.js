import { PROVIDER_LIMITS, ProviderDtoError } from "../contracts/data_provider.js";
import { loadProviderSkeleton, useLazyProvider } from "./provider_lazy_loader.js";

export const PROVIDER_IMPORT_POLICY = Object.freeze({ maximumModules: 256, maximumObjects: PROVIDER_LIMITS.maxObjects,
  maximumValues: PROVIDER_LIMITS.maxValues, maximumCharacters: PROVIDER_LIMITS.maxTotalCharacters });

function accountSnapshot(value, budget) {
  if (++budget.values > PROVIDER_IMPORT_POLICY.maximumValues) throw new ProviderDtoError("$.modules", "initial Provider value budget exceeded");
  if (typeof value === "string") budget.characters += value.length;
  if (value && typeof value === "object") {
    if (!Array.isArray(value) && ++budget.objects > PROVIDER_IMPORT_POLICY.maximumObjects)
      throw new ProviderDtoError("$.modules", "initial Provider object budget exceeded");
    for (const [key, child] of Object.entries(value)) {
      budget.characters += key.length;
      accountSnapshot(child, budget);
    }
  }
  if (budget.characters > PROVIDER_IMPORT_POLICY.maximumCharacters)
    throw new ProviderDtoError("$.modules", "initial Provider text budget exceeded");
}

// Transport and domain conversion are injected. This initial bounded snapshot
// loader never installs partial results or changes the displayed document.
export async function loadProviderDocument({ client, toDocument, signal, context, isCurrent = () => true, onProgress, refreshView }) {
  const options = { signal, context, isCurrent };
  const check = () => {
    if (signal?.aborted || !isCurrent()) throw Object.assign(new Error("Provider import cancelled"), { name: "AbortError", code: "CANCELLED" });
  };
  const progress = value => {
    check();
    try { onProgress?.(value); } catch { /* Observers cannot change a provider request. */ }
    check();
  };
  progress({ phase: "connecting", detail: "Connecting to provider" });
  const capabilities = await client.request("provider.getCapabilities", {}, options);
  progress({ phase: "fetching", detail: "Fetching design information from provider" });
  const info = await client.request("design.getInfo", {}, options);
  check();
  const label = `${capabilities.providerName} · ${info.designId} · rev ${info.sourceRevision}`;
  if (useLazyProvider(info, capabilities)) {
    progress({ phase: "fetching", detail: "Fetching top-level provider directory" });
    return loadProviderSkeleton({ client, info, capabilities, toDocument, label, options, refreshView });
  }
  const maximumModules = Math.min(info.moduleCount, PROVIDER_IMPORT_POLICY.maximumModules);
  if (info.topModules.length > maximumModules) throw new ProviderDtoError("$.modules", "initial Provider module budget exceeded");
  const queue = [...info.topModules].sort(), queued = new Set(queue), seen = new Set(), modules = [];
  const budget = { objects: 0, values: 0, characters: 0 };
  let cursor = 0;
  while (cursor < queue.length) {
    progress({ phase: "fetching", detail: "Fetching modules from provider", completed: modules.length, total: maximumModules });
    const moduleName = queue[cursor++];
    if (seen.has(moduleName)) continue;
    if (seen.size >= maximumModules)
      throw new ProviderDtoError("$.modules", "initial Provider module budget exceeded");
    seen.add(moduleName);
    const dto = await client.request("design.getModuleGraph", { designId: info.designId, revision: info.sourceRevision,
      moduleName, occurrencePath: [], includeLeafCells: true }, options);
    check();
    accountSnapshot(dto, budget);
    modules.push(dto);
    const children = dto.cells.filter(cell => cell.isHinst).map(cell => cell.moduleName).sort();
    for (const child of children) if (!queued.has(child)) {
      if (queued.size >= maximumModules) throw new ProviderDtoError("$.modules", "initial Provider module budget exceeded");
      queued.add(child); queue.push(child);
    }
  }
  progress({ phase: "preparing", detail: "Preparing live design" });
  return { document: toDocument(info, modules, { name: label }), label, capabilities, info };
}
