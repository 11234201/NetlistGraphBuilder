import { normalizeProviderParams, normalizeProviderResult, ProviderDtoError } from "../contracts/data_provider.js";
import { readErrorField } from "../foundation/log_details.js";
import { immutableSnapshot } from "../foundation/immutable_snapshot.js";

const caches = new WeakMap(), failures = new WeakMap();
const cancelled = () => Object.assign(new Error("Provider workspace request was cancelled"), { name: "AbortError" });
function check(source, signal) {
  if (source.signal.aborted || signal?.aborted || source.isCurrent && source.isCurrent() !== true) throw cancelled();
}
export function captureProviderWorkspaceFailure(error, context) {
  if (readErrorField(error, "name") === "AbortError") return error;
  if (!error || !["object", "function"].includes(typeof error)) error = new Error("Provider workspace query failed", { cause: error });
  failures.set(error, Object.freeze(context));
  return error;
}
export function readProviderWorkspaceFailure(error) { return error && failures.get(error) || null; }
function validateScope(dto, params) {
  if (dto.designId !== params.designId || dto.sourceRevision !== params.revision ||
      dto.rootModuleName !== params.rootModuleName || dto.module.canonicalId !== params.moduleName ||
      JSON.stringify(dto.module.occurrencePath) !== JSON.stringify(params.occurrencePath))
    throw new ProviderDtoError("$.result", "trace belongs to another workspace scope");
  if (dto.module.cells.length + dto.module.ports.length > params.maxNodes)
    throw new ProviderDtoError("$.result.module", "trace exceeds the requested node budget");
}

// Composition supplies source identity conversion and graph policy. This use
// case owns only request lifetimes, validated scope, bounded DTO reuse and errors.
export async function queryProviderWorkspaceRequest({ source, context, signal, makeParams, toResult,
  ownsProjectionFailure = () => true }) {
  const controller = new AbortController(), abort = () => controller.abort();
  let cache, key, projecting = false;
  source.signal.addEventListener("abort", abort, { once: true });
  signal?.addEventListener("abort", abort, { once: true });
  try {
    check(source, signal);
    const params = normalizeProviderParams("design.traceSubgraph", makeParams());
    const { requestId, ...stable } = params; key = JSON.stringify(stable);
    // One session client shares eight entries across all loaded modules/lanes.
    cache = caches.get(source.client); if (!cache) { cache = new Map(); caches.set(source.client, cache); }
    let dto = cache.get(key);
    if (!dto) {
      dto = immutableSnapshot(normalizeProviderResult("design.traceSubgraph", await source.client.request("design.traceSubgraph", params,
        { signal: controller.signal, isCurrent: () => !controller.signal.aborted && !source.signal.aborted && (!source.isCurrent || source.isCurrent() === true), context })));
      check(source, signal); validateScope(dto, params);
    }
    check(source, signal);
    projecting = true;
    const result = await toResult(dto, params);
    projecting = false;
    check(source, signal);
    if (!cache.has(key)) {
      if (cache.size >= 8) cache.delete(cache.keys().next().value);
      cache.set(key, dto);
    }
    return result;
  } catch (error) {
    if (source.signal.aborted || signal?.aborted) throw cancelled();
    if (projecting && !ownsProjectionFailure(error)) throw error;
    if (readErrorField(error, "name") !== "AbortError") cache?.delete(key);
    throw captureProviderWorkspaceFailure(error, context);
  } finally {
    source.signal.removeEventListener("abort", abort); signal?.removeEventListener("abort", abort);
  }
}
