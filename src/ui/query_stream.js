// Forward-only Provider cursors do not promise replay. Never drop a live
// reference that can still be clicked. Path pages are independently readable.
const RETAINED_BATCHES = 12;
const PREFETCH_ROWS = 3;

export function createQueryStream({ read, current, onChange, onFailure, onCancel, onPartial, pageSize, initial }) {
  const cached = new Map(), cursors = new Set(), seen = new Set();
  let length = 0, cursor = pageSize ? 0 : null, pending, retry, stopped, disposed = false;
  let previousFailure = false, range;
  const active = () => !disposed && current();
  const api = {
    get length() { return length; },
    get loading() { return Boolean(pending); },
    get retryable() { return Boolean(retry); },
    get partial() { return Boolean(stopped && stopped !== "complete"); },
    get more() { return !stopped && !pending && !retry; },
    get status() {
      const prefix = length ? length + " loaded · " : "";
      if (retry) return prefix + "Results unavailable";
      if (pending) return prefix + "Loading…";
      if (stopped === "complete") return length === 1 ? "1 result" : length + " results";
      return prefix + (stopped || "More available");
    },
    at(i) {
      if (i < 0 || i >= length) return;
      if (pageSize) return cached.get(Math.floor(i / pageSize))?.items[i % pageSize];
      for (const { start, items } of cached.values()) if (i >= start && i < start + items.length) return items[i - start];
    },
    // Called after scrolling or a keyboard move, never in a fetch loop.
    show(start, end, allowContinuation = true) {
      range = { start, end };
      if (!active() || pending || retry) return;
      if (pageSize) {
        const first = Math.max(0, Math.floor(start / pageSize));
        const last = Math.floor((Math.min(length, end) - 1) / pageSize);
        for (let page = first; page <= last; page++) {
          if (!cached.has(page)) return load(page, true);
        }
      }
      if (allowContinuation && !stopped && end >= length - PREFETCH_ROWS) load(cursor);
    },
    resume() {
      if (retry) load(retry.cursor, retry.replay);
      else if (api.more) load(cursor);
    },
    destroy() {
      disposed = true;
      pending?.abort();
      cached.clear();
      cursors.clear();
      seen.clear();
    }
  };

  function accept(batch, requested, replay) {
    const { items, nextCursor, truncated } = batch;
    if (replay) {
      if (items.length !== Math.min(pageSize, length - requested * pageSize)) throw new Error("Endpoint results changed");
    } else {
      const ids = pageSize ? [] : items.filter(row => row.id).map(row => row.id);
      if (new Set(ids).size < ids.length || ids.some(id => seen.has(id))) {
        stopped = "Partial results · repeated batch";
        return;
      }
      for (const id of ids) seen.add(id);
      if (nextCursor == null) stopped = truncated ? batch.partialMessage || "Partial results · refine search" : "complete";
      else if (!items.length || cursors.has(nextCursor)) stopped = "Partial results · no progress";
      else if (!pageSize && cached.size + 1 >= RETAINED_BATCHES) stopped = "Search limit reached · refine search";
      if (!pageSize) cursors.add(nextCursor);
      cursor = nextCursor;
    }
    const start = pageSize ? requested * pageSize : length;
    cached.set(requested, { start, items });
    if (!replay) length = start + items.length;
    if (pageSize && cached.size > RETAINED_BATCHES) {
      // Retain the nearest batches to the window even after an arbitrary
      // command jump and re-read any evicted page by its absolute number.
      const center = range ? (range.start + range.end) / (2 * pageSize) : requested;
      const farthest = [...cached.keys()].filter(page => page !== requested)
        .sort((a, b) => Math.abs(b - center) - Math.abs(a - center))[0];
      cached.delete(farthest);
    }
  }

  function load(requested, replay = false) {
    if (!active() || pending) return;
    const controller = new AbortController();
    retry = null;
    pending = controller;
    function failed(error) {
      if (!active()) return;
      pending = null;
      if (error?.name === "AbortError" || error?.code === "CANCELLED") { onCancel?.(); return; }
      if (!pageSize && error?.code === "provider.invalid-dto" && error.path === "$.result.nextCursor") {
        // The Provider has already logged this protocol violation. Retrying
        // the identical cursor cannot advance a forward-only reader.
        stopped = "Partial results · no progress";
        onChange(api);
        return;
      }
      retry = { cursor: requested, replay };
      if (!previousFailure) {
        previousFailure = true;
        try { onFailure?.(error, length); } catch { /* Reporting cannot hide retry. */ }
      }
      onChange(api);
    }
    function done(batch) {
      if (!active()) return;
      pending = null;
      accept(batch, requested, replay);
      // The Provider reader already reports its own truncated terminal page.
      if (api.partial && !(batch.truncated && batch.nextCursor == null)) {
        try { onPartial?.(new Error(stopped), length); } catch { /* Keep partial results readable. */ }
      }
      previousFailure = false;
      onChange(api, true);
    }
    try {
      const result = read(requested, controller.signal);
      if (result?.then) {
        onChange(api);
        result.then(done).catch(failed);
      } else done(result);
    } catch (error) { failed(error); }
  }
  if (initial) accept(initial, initial.page, false);
  return api;
}
