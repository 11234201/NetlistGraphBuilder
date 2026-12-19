import { createEndpointScan, findPathEndpoints } from "../search/path_endpoint_search.js";
import { SHOW_PATH_POLICY } from "../contracts/show_path.js";
import { createQueryStream } from "./query_stream.js";

const pageSize = SHOW_PATH_POLICY.pageSize;
let nextStream = 0;

function coverageMessage({ reason, occurrences, examined, limit }) {
  const name = { depth: "depth", instances: "instance", objects: "object" }[reason];
  return `Partial results · ${name} limit ${limit} · checked ${occurrences} instances and ${examined} objects. ` +
    (reason === "instances" ? "Enter a full path or choose a smaller root." : "Choose a smaller root module.");
}

export function createPathSearch({ context, getDraft, display, redraw, fail, partial }) {
  const scan = createEndpointScan();
  let command, reader;
  const labelCache = new WeakMap();
  const active = (owner, now = context()) => owner.scope === now?.scope && owner.graph === now?.graph;
  const draftMatches = (mode, root) => mode === getDraft()?.acrossHierarchy && root === getDraft()?.rootModuleName;
  const currentReader = () => reader && active(reader.owner) && draftMatches(reader.draftMode, reader.query.root);
  function prepareLabels(owner, draft) {
    if (!owner?.lookup || !owner.graph) return;
    let cache = labelCache.get(owner.graph);
    if (!cache || cache.scope !== owner.scope) {
      cache = { scope: owner.scope, labels: new Map() };
      labelCache.set(owner.graph, cache);
    }
    const { labels } = cache;
    const keys = new Set([...(draft?.starts || []), ...(draft?.through || []), ...(draft?.ends || [])]);
    for (const key of labels.keys()) if (!keys.has(key)) labels.delete(key);
    const missing = [...keys].filter(key => !labels.has(key) && !owner.hierarchy?.label(key, draft.rootModuleName));
    if (!missing.length) return;
    // Drafts have a bounded number of entries. Never fetch the whole index
    // just to render their labels after a view or session restore.
    // A removed and re-added endpoint can have a newer lookup for the same
    // key. Retire only this batch's placeholders on failure or a side switch.
    const pending = Symbol();
    for (const key of missing) labels.set(key, pending);
    const owns = key => labels.get(key) === pending;
    const current = () => labelCache.get(owner.graph) === cache && active(owner) && missing.some(owns);
    async function load() {
      let published = false;
      try {
        const result = await owner.lookup({ kind: "labels", keys: missing }, { isCurrent: current });
        if (!current()) return;
        missing.forEach((key, index) => { if (owns(key)) labels.set(key, result[index] || key); });
        published = true;
        redraw();
      } catch (error) {
        if ((published || current()) && error?.name !== "AbortError" && error?.code !== "CANCELLED") {
          fail(error, "show-path.inspect", owner);
        }
      } finally {
        for (const key of missing) if (owns(key)) labels.delete(key);
      }
    }
    load();
  }
  function label(key) {
    const owner = context(), root = getDraft()?.rootModuleName;
    const endpoint = owner?.hierarchy?.describe?.(key, root);
    if (endpoint) return endpoint.label + " · " + endpoint.kind + " in " + endpoint.owner;
    const hierarchyLabel = owner?.hierarchy?.label(key, root);
    if (hierarchyLabel) return hierarchyLabel;
    if (!owner?.lookup) return owner?.index().endpoints.get(key)?.label || key;
    const cache = labelCache.get(owner.graph);
    const value = cache?.scope === owner.scope && cache?.labels.get(key);
    return typeof value === "string" ? value : key;
  }
  function clear() {
    command?.abort();
    const old = reader;
    reader = null;
    if (!old) return;
    old.rows.destroy();
    scan.release(old.id);
    // A replacement may already own the shared Worker by the time this
    // request runs. The Worker releases only the specified stream.
    old.owner.lookup?.releaseScan?.(old.id).catch(error => {
      if (active(old.owner) && error?.name !== "AbortError") fail(error, "show-path.release-scan", old.owner);
    });
    display(null);
  }
  function batch(rows, page) {
    return { page, items: rows.slice(0, pageSize), nextCursor: rows.length > pageSize ? page + 1 : null,
      ...(rows.coverage && { coverage: rows.coverage, truncated: true, partialMessage: coverageMessage(rows.coverage) }) };
  }
  function open(owner, query, initial) {
    clear();
    const id = ++nextStream;
    const valid = () => reader?.id === id && currentReader();
    let warned = false;
    function reportCoverage(value) {
      if (!value.coverage || warned || !valid()) return value;
      warned = true;
      try { partial?.(owner, { requestId: "endpoints:" + id, ...value.coverage }); }
      catch { /* A log failure cannot hide a partial batch. */ }
      return value;
    }
    const rows = createQueryStream({
      pageSize, initial, current: valid,
      read(page, signal) {
        const request = { ...query, page, stream: id };
        const items = owner.lookup ? owner.lookup(request, { signal, isCurrent: valid }) : scan.read(owner, request);
        const ready = values => reportCoverage(batch(values, page));
        return items?.then ? items.then(ready) : ready(items);
      },
      onChange: (value, changed) => display(value, { changed }),
      onFailure: (error, loaded) => fail(error, "show-path.find", owner, { requestId: "endpoints:" + id, loaded }),
      onCancel: clear
    });
    // A command can inspect another hierarchy mode without changing the
    // draft. Keep its explicit mode through panel sync and ui page.
    reader = { id, owner, query, rows, draftMode: getDraft()?.acrossHierarchy };
    if (initial) {
      reportCoverage(initial);
      display(rows, { term: query.term, index: initial.page * pageSize });
    }
    else rows.resume();
  }
  function refresh(term, edited = false) {
    if (edited) command?.abort();
    const owner = context();
    // A panel-open observer can run while an explicit command resolves
    // its first page. An unchanged, blank input must not cancel that read.
    if (!owner || !term.trim()) { if (reader) clear(); return; }
    const { acrossHierarchy, rootModuleName: root } = getDraft() || {};
    const query = { kind: "find", term, acrossHierarchy, root };
    if (reader && active(reader.owner, owner) && reader.query.term === term &&
        reader.draftMode === acrossHierarchy && reader.query.root === root) return;
    open(owner, query);
  }
  async function searchAt(term, page, acrossHierarchy = getDraft()?.acrossHierarchy, signal) {
    if (!Number.isSafeInteger(page) || page <= 0) throw Object.assign(new Error("Expected a positive page number"), { code: "INVALID_ARGUMENT" });
    const owner = context();
    command?.abort();
    const ticket = command = new AbortController();
    const abort = () => ticket.abort();
    const query = { kind: "find", term, acrossHierarchy, root: getDraft()?.rootModuleName, page: page - 1 };
    const mode = getDraft()?.acrossHierarchy;
    const isCurrent = () => !ticket.signal.aborted && active(owner) && draftMatches(mode, query.root);
    try {
      signal?.throwIfAborted();
      signal?.addEventListener("abort", abort, { once: true });
      const rows = owner.lookup ? await owner.lookup(query, { signal: ticket.signal, isCurrent }) : findPathEndpoints(owner, query);
      if (!isCurrent()) throw new DOMException("Search superseded", "AbortError");
      if (page > 1 && !rows.length) {
        if (rows.coverage) throw Object.assign(new Error(coverageMessage(rows.coverage)),
          { code: "show-path.budget", pathContext: rows.coverage });
        throw Object.assign(new Error("Endpoint page is out of range"), { code: "PAGE_OUT_OF_RANGE" });
      }
      const initial = batch(rows, page - 1);
      command = null;
      open(owner, query, initial);
      return { page, entries: initial.items, more: initial.nextCursor !== null,
        ...(rows.coverage && { partial: true, coverage: rows.coverage }) };
    } finally {
      signal?.removeEventListener("abort", abort);
      if (command === ticket) command = null;
    }
  }
  return {
    refresh, searchAt, prepareLabels, label, clear,
    at(index) { return currentReader() ? reader.rows.at(index) : null; },
    currentMode() { return currentReader() ? reader.query.acrossHierarchy : undefined; }
  };
}
