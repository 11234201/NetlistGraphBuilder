// Runtime capabilities stay outside immutable IR and serialized documents.
const sources = new WeakMap();

export function registerProviderModuleSource(module, source) {
  if (!module || !Object.isFrozen(module) || typeof source?.client?.request !== "function" ||
      typeof source.info?.designId !== "string" || !source.info.designId ||
      !Number.isSafeInteger(source.info.sourceRevision) || source.info.sourceRevision < 1 ||
      module.providerBinding?.designId !== source.info.designId ||
      module.providerBinding?.sourceRevision !== source.info.sourceRevision)
    throw new TypeError("Provider source requires an immutable module and matching source identity");
  for (const name of ["isCurrent", "availableRevision"])
    if (source[name] !== undefined && typeof source[name] !== "function") throw new TypeError("Invalid Provider source capability");
  if (source.capabilities !== undefined && (!Array.isArray(source.capabilities) || source.capabilities.length > 64))
    throw new TypeError("Provider source capabilities require bounded capability names");
  const capabilityNames = [];
  for (let index = 0; index < (source.capabilities?.length || 0); index++) {
    const descriptor = Object.getOwnPropertyDescriptor(source.capabilities, String(index)), value = descriptor?.value;
    if (!descriptor || !Object.hasOwn(descriptor, "value") || typeof value !== "string" || !value || value.length > 256)
      throw new TypeError("Provider source capabilities require bounded capability names");
    capabilityNames.push(value);
  }
  sources.get(module)?.dispose();
  const sourceSignal = source.signal;
  const controller = new AbortController();
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true; controller.abort();
    sourceSignal?.removeEventListener("abort", dispose);
    if (sources.get(module) === record) sources.delete(module);
  };
  const record = Object.freeze({ client: source.client,
    capabilities: Object.freeze([...new Set(capabilityNames)]),
    info: Object.freeze({ designId: source.info.designId, sourceRevision: source.info.sourceRevision }),
    documentId: source.documentId, isCurrent: source.isCurrent,
    availableRevision: source.availableRevision, signal: controller.signal, dispose });
  sources.set(module, record);
  sourceSignal?.addEventListener("abort", dispose, { once: true });
  if (sourceSignal?.aborted) dispose();
  return dispose;
}

export function getProviderModuleSource(module) { return sources.get(module) || null; }
