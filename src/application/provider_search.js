import { normalizeProviderResult, ProviderDtoError } from "../contracts/data_provider.js";
import { createObjectRef } from "../contracts/object_ref.js";

let nextSearch = 0;
const prefix = globalThis.crypto?.randomUUID?.() || Math.random().toString(36).slice(2);
const cancelled = () => Object.assign(new Error("Provider search cancelled"), { name: "AbortError" });

// The cursor is opaque to the UI. A search is bound to the committed Single
// scope, never to a later revision, a Compare pair or a replacement document.
export function createProviderSearch({ source, rootModuleName, isCurrent, wasReported = () => false, logProcess = source.lazy?.logProcess }) {
  const { designId, sourceRevision } = source.info, documentId = source.documentId;
  return async function search(query, { signal, cursor = null, limit = 30 } = {}) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    const current = () => !controller.signal.aborted && !signal?.aborted && !source.signal.aborted &&
      source.isCurrent?.() !== false && isCurrent();
    const requestId = `search:${prefix}:${++nextSearch}`;
    const context = { operation: "provider.search", requestId, designId, documentId,
      documentRevision: sourceRevision, rootModuleName };
    function report(level, code, error) {
      try { Promise.resolve(logProcess?.(level, "navigation", "Provider search " + (level === "warning" ? "was truncated" : "failed"),
        { ...context, code, error, outcome: "retained-workspace" }, { onlyIfUnreported: true })).catch(() => {}); }
      catch { /* Logging may not replace search results or errors. */ }
    }
    source.signal.addEventListener("abort", abort, { once: true });
    signal?.addEventListener("abort", abort, { once: true });
    try {
      if (!current()) throw cancelled();
      const page = normalizeProviderResult("design.searchObjects", await source.client.request("design.searchObjects",
        { designId, revision: sourceRevision, rootModuleName, query, requestId, cursor, limit },
        { context, signal: controller.signal, isCurrent: current }));
      if (!current()) throw cancelled();
      if (page.rootModuleName !== undefined && page.rootModuleName !== rootModuleName)
        throw new ProviderDtoError("$.result.rootModuleName", "search page belongs to another hierarchy root");
      if (page.designId !== designId || page.sourceRevision !== sourceRevision || page.items.length > limit)
        throw new ProviderDtoError("$.result", "search page does not match the query");
      if (page.nextCursor !== null && page.nextCursor === cursor)
        throw new ProviderDtoError("$.result.nextCursor", "search cursor did not advance");
      const items = page.items.map(({ cellType, childCount, ...ref }) => {
        const { moduleName, occurrencePath, canonicalId, kind } = ref;
        const id = JSON.stringify([rootModuleName, moduleName, occurrencePath, kind, canonicalId, ref.signalSpan]);
        return { id, kind, label: ref.displayName, moduleName, documentId, sourceRevision, rootModuleName, occurrencePath,
          detail: [cellType, ...occurrencePath].filter(Boolean).join(" / "), target: { kind, name: canonicalId },
          objectRef: createObjectRef({ documentId, unitId: moduleName, kind, occurrencePath, localId: canonicalId }),
          providerObjectRef: ref };
      });
      if (page.truncated && page.nextCursor === null)
        report("warning", "provider.search-truncated", new ProviderDtoError("$.result.items", "search returned a partial page"));
      return { items, nextCursor: page.nextCursor, truncated: page.truncated };
    } catch (error) {
      if (error?.name === "AbortError" || error?.code === "CANCELLED") throw cancelled();
      let active = true, reported = false;
      try { active = current(); } catch { /* Preserve the first failure if the scope lookup also failed. */ }
      if (!active) throw cancelled();
      try { reported = wasReported(error); } catch { /* Diagnostics cannot replace the original search failure. */ }
      if (!reported) report("error", error?.code || "provider.search-failed", error);
      throw error;
    } finally {
      source.signal.removeEventListener("abort", abort);
      signal?.removeEventListener("abort", abort);
    }
  };
}
