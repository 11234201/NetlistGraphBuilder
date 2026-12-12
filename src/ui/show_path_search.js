import { findPathEndpoints } from "../search/path_endpoint_search.js";
import { SHOW_PATH_POLICY } from "../contracts/show_path.js";

export function createPathSearch({ context, getDraft, display, redraw, fail }) {
  let generation = 0;
  const labelCache = new WeakMap();
  const active = owner => owner.scope === context()?.scope && owner.graph === context()?.graph;
  function prepareLabels(owner, draft) {
    if (!owner?.lookup || !owner.graph) return;
    if (!labelCache.has(owner.graph)) labelCache.set(owner.graph, new Map());
    const labels = labelCache.get(owner.graph);
    const keys = new Set([...(draft?.starts || []), ...(draft?.through || []), ...(draft?.ends || [])]);
    for (const key of labels.keys()) if (!keys.has(key)) labels.delete(key);
    const missing = [...keys].filter(key => !labels.has(key) && !owner.hierarchy?.label(key, draft.rootModuleName));
    if (!missing.length) return;
    // Drafts have a bounded number of entries. Never fetch the whole index
    // just to render their labels after a view or session restore.
    for (const key of missing) labels.set(key, key);
    owner.lookup({ kind: "labels", keys: missing }).then(result => {
      if (!active(owner)) return;
      missing.forEach((key, index) => { if (labels.has(key)) labels.set(key, result[index]); });
      redraw();
    }).catch(error => {
      if (active(owner) && error?.name !== "AbortError") fail(error, "show-path.inspect", owner);
    });
  }
  function label(key) {
    const owner = context();
    return owner?.hierarchy?.label(key, getDraft()?.rootModuleName) ||
      (owner?.lookup ? labelCache.get(owner.graph)?.get(key) : owner?.index().endpoints.get(key)?.label) || key;
  }
  function find(term, page, acrossHierarchy = getDraft()?.acrossHierarchy, command = false) {
    const owner = context(), ticket = ++generation;
    if (!owner || !term.trim()) return [];
    const query = { kind: "find", term, page, acrossHierarchy, root: getDraft()?.rootModuleName };
    if (!owner.lookup) return findPathEndpoints(owner, query);
    const isCurrent = () => active(owner) && (ticket === generation || command);
    return owner.lookup(query, { isCurrent }).then(rows => {
      if (!isCurrent()) throw new DOMException("Search superseded", "AbortError");
      return rows;
    });
  }
  function refresh(term, page) {
    const owner = context();
    const result = find(term, page);
    if (!result?.then) return display(result);
    const ticket = generation;
    display(null);
    result.then(display).catch(error => {
      if (ticket === generation && active(owner) && error?.name !== "AbortError") {
        display(undefined);
        fail(error, "show-path.inspect", owner);
      }
    });
  }
  async function searchAt(term, page, acrossHierarchy) {
    if (!Number.isSafeInteger(page) || page <= 0) throw Object.assign(new Error("Expected a positive page number"), { code: "INVALID_ARGUMENT" });
    const rows = await find(term, page - 1, acrossHierarchy, true);
    if (page > 1 && !rows.length) throw Object.assign(new Error("Endpoint page is out of range"), { code: "PAGE_OUT_OF_RANGE" });
    const entries = rows.slice(0, SHOW_PATH_POLICY.pageSize);
    display(rows, term, page - 1);
    return { page, entries, more: rows.length > entries.length };
  }
  return { refresh, searchAt, prepareLabels, label };
}
