import { categoryRows, listMatches, listWindow, matchedPosition, rowHeights } from "./list_window.js";
import { buildRow, continuousListAt, createSurface, scrollParent, trackList } from "./list_surface.js";
import { registerListProvider } from "./list_registry.js";

export { continuousListAt, disposeContinuousLists } from "./list_surface.js";

const clamp = (i, n) => Math.max(0, Math.min(i, n - 1));
const control = "button:not(:disabled),a,input,summary,[tabindex]";
function focusRow(row) {
  const target = row?.matches(control) ? row : row?.querySelector("[data-list-primary]:not(:disabled)") || row?.querySelector(control);
  target?.focus({ preventScroll: true });
}

export function mountContinuousList(host, options) {
  continuousListAt(host)?.destroy();
  const { state = {}, pageSize = 100, page = 0, estimate = 36,
    keyAt = i => i, ref, textAt, onError, onPage, onRange } = options;
  const root = options.scrollRoot || scrollParent(host);
  let selectedIndex = options.selectedIndex ?? -1;
  const surface = createSurface(host, root, options);
  const { rows, input, clear, go, retry, reveal, category } = surface;
  const events = new AbortController();
  const listen = (element, type, fn) => element?.addEventListener(type, fn, { signal: events.signal });
  let count = options.count, matches, heights, total = 0, lastWindow, frame, failed = false, disposed = false;
  let current = page, lastScroll, pending, hidden = false, dirty = true, width = 0, composing = false;
  let retryFilter, needsMeasurement = false;
  let base = categoryRows(options.categories, state.category, count);
  if (category) category.value = base ? state.category : "";
  const rowOptions = category ? { ...options, rowNumber: i => matchedPosition(base, i) + 1 } : options;
  const original = pos => matches ? matches[pos] : pos;
  const position = index => matchedPosition(matches, index);
  const getRow = pos => rows.querySelector(':scope > [data-list-position="' + pos + '"]');
  const pages = () => Math.max(1, Math.ceil(total / pageSize));

  function indexRows(query) {
    if (base) {
      const positions = listMatches(base.length, i => textAt(base[i]), query);
      matches = positions ? positions.map(i => base[i]) : base;
    } else matches = listMatches(count, textAt, query);
    total = matches?.length ?? count;
    heights = rowHeights(total, estimate);
    lastWindow = null;
    dirty = true;
    if (input) input.value = query;
    state.query = query;
  }
  function save(pos, inset) {
    if (!total) return;
    state.index = original(clamp(pos, total));
    state.key = keyAt(state.index);
    state.inset = inset;
    current = Math.floor(clamp(pos, total) / pageSize);
    onPage?.(current);
  }
  function restored() {
    let index = clamp(state.index ?? page * pageSize, count);
    if (state.key !== undefined && count && state.key !== keyAt(index)) {
      const found = options.findKey?.(state.key);
      if (found >= 0) index = found;
    }
    const pos = position(index);
    return pos < 0 ? 0 : clamp(pos, total);
  }

  // Build every replacement before touching the committed rows. Adjacent
  // windows retain overlapping DOM nodes, including open disclosure controls.
  function commit(win) {
    const { first, last } = win;
    const existing = new Map();
    if (!dirty) for (const row of rows.children) existing.set(Number(row.dataset.listPosition), row);
    const next = [];
    for (let i = first; i < last; i++) {
      next.push(existing.get(i) || buildRow(rows, rowOptions, original(i), i, total));
    }
    const keep = new Set(next);
    const active = host.ownerDocument.activeElement;
    for (const row of [...rows.children]) {
      if (keep.has(row)) continue;
      if (row.contains(active)) {
        // Focus must never transfer to a different object just because the
        // user dragged the thumb past a focused row.
        host.tabIndex = -1;
        host.focus({ preventScroll: true });
      }
      rowObserver.unobserve(row);
      row.remove();
    }
    let previous;
    for (const row of next) {
      if (row.parentElement !== rows) {
        rows.insertBefore(row, previous ? previous.nextElementSibling : rows.firstElementChild);
        rowObserver.observe(row);
      }
      previous = row;
    }
    dirty = false;
  }
  function spaces(win) {
    rows.style.setProperty("--list-before", win.before + "px");
    rows.style.setProperty("--list-after", win.after + "px");
  }
  function report(error, win) {
    if (error?.name === "AbortError" || error?.code === "CANCELLED") return;
    if (!failed) {
      failed = true;
      try { onError?.({ error, ref, start: win?.first, end: win?.last }); } catch { /* Keep Retry available. */ }
    }
    surface.noteText("Could not display this list.", true);
  }
  function paint(request, remote = false, measure = true) {
    if (disposed || failed && !request) return;
    if (!host.getClientRects().length) {
      if (request) pending = request;
      if (!hidden) {
        rowObserver.disconnect();
        rows.replaceChildren();
        hidden = dirty = true;
        lastWindow = null;
      }
      return;
    }
    request ||= pending;
    pending = null;
    const scroll = root.scrollTop;
    let win;
    try {
      if (hidden || width !== host.clientWidth) {
        if (width && lastWindow && lastWindow.y >= 0 && lastWindow.start < total) {
          request ||= { pos: restored(), inset: state.inset };
        }
        if (width !== host.clientWidth) heights = rowHeights(total, estimate);
        width = host.clientWidth;
        surface.resize();
        hidden = false;
      }
      const { y, height, zoom } = surface.metrics();
      const target = total && request ? clamp(request.pos, total) : null;
      win = listWindow(heights, total, y, height, target, lastWindow);
      const replace = dirty || win.first !== lastWindow?.first || win.last !== lastWindow?.last;
      if (replace) commit(win);
      const anchor = target ?? clamp(win.start, total);
      const oldOffset = heights.offset(anchor);
      // Scrolling inside the buffer cannot change row heights. ResizeObserver
      // requests a measurement if wrapping, disclosures or the dock change.
      const measured = replace || measure ? Array.from(rows.children,
        row => [Number(row.dataset.listPosition), row.getBoundingClientRect().height / zoom]) : [];
      let changed = false;
      for (const [pos, size] of measured) changed = heights.measure(pos, size) || changed;
      const correction = heights.offset(anchor) - oldOffset;
      if (changed) {
        // The measured range may now cover fewer rows. Keep this frame's
        // mounted bounds and let the next frame adjust them exactly once.
        const next = listWindow(heights, total, y + correction, height, target, lastWindow);
        const before = Math.max(0, heights.offset(win.first) - next.shift);
        const extent = heights.offset(next.last) - heights.offset(next.first) + next.before + next.after;
        const after = Math.max(0, extent - before - (heights.offset(win.last) - heights.offset(win.first)));
        win = { ...next, first: win.first, last: win.last, before, after };
      }
      if (win.before !== lastWindow?.before || win.after !== lastWindow?.after) spaces(win);
      if (target != null) {
        root.scrollTop += win.y - surface.metrics().y + (request.inset || 0);
      } else if (y >= 0 && win.start < total && (correction || Math.abs(win.y - y) > 0.5)) {
        root.scrollTop += win.y - y;
      }
      const buffered = !replace && !measure && target == null && !win.shift && !lastWindow?.shift;
      const top = buffered ? y : surface.metrics().y;
      const start = Math.min(total, heights.index(top + win.shift + 0.5));
      const end = Math.min(total, heights.index(top + win.shift + height - 0.5) + 1);
      const range = { start, end, total };
      const selected = position(selectedIndex);
      surface.status(range, base?.length ?? count, selectedIndex >= 0 && (selected < start || selected >= end), heights.offset(total), height);
      if (target != null) save(target, request.inset || 0);
      else if (total && start < total && top + height > 0 && (lastScroll !== scroll || lastScroll == null)) {
        save(start, top < 0 ? 0 : top + win.shift - heights.offset(start));
      }
      if (request?.focus) focusRow(getRow(target));
      lastScroll = buffered ? scroll : root.scrollTop;
      lastWindow = { ...win, y: top, start, end };
      if (changed) schedule();
      if (failed) surface.noteText("");
      failed = false;
      onRange?.(range);
    } catch (error) {
      if (remote) throw error;
      pending = request;
      report(error, win);
    }
  }
  function schedule(measure = true) {
    if (disposed || failed) return;
    needsMeasurement ||= measure !== false;
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = null;
      const measureRows = needsMeasurement;
      needsMeasurement = false;
      paint(undefined, false, measureRows);
    });
  }
  function filter(query, index, nextCategory = state.category, focus = false) {
    const changeCategory = nextCategory !== state.category;
    if (!failed && state.query === query && index == null && !changeCategory) return;
    const previous = { matches, total, heights, lastWindow, query: state.query, dirty,
      base, category: state.category, beforeFilter: state.beforeFilter };
    let indexed = false;
    try {
      if (changeCategory) {
        base = categoryRows(options.categories, nextCategory, count);
        category.value = state.category = nextCategory;
        delete state.beforeFilter;
      } else if (!state.query) state.beforeFilter = { index: state.index, inset: state.inset };
      const restore = query ? null : state.beforeFilter;
      indexRows(query);
      indexed = true;
      paint({ pos: Math.max(0, position(index ?? restore?.index ?? original(0) ?? 0)),
        inset: index == null ? restore?.inset : 0, focus });
    } catch (error) { report(error); }
    // Keep navigation and remote pages on the same version as the rows.
    if (failed && (!indexed || dirty)) {
      ({ matches, total, heights, lastWindow, dirty, base } = previous);
      state.category = previous.category;
      state.beforeFilter = previous.beforeFilter;
      if (category) category.value = state.category || "";
      if (input && index != null) input.value = previous.query;
      state.query = previous.query;
    }
    retryFilter = failed ? () => filter(query, index, nextCategory, focus) : null;
    if (failed) return;
    surface.noteText("");
    if (!query) delete state.beforeFilter;
  }
  function goTo(index, { focus = true } = {}) {
    if (!Number.isSafeInteger(index) || index < 0 || index >= count) return false;
    surface.noteText("");
    if (position(index) < 0) {
      filter("", index, base && matchedPosition(base, index) < 0 ? "" : state.category, focus);
      if (failed || position(index) < 0) return false;
      surface.noteText("Filter cleared to show this row.");
      return true;
    }
    paint({ pos: position(index), focus });
    return !failed;
  }
  function openPage(number) {
    if (!Number.isSafeInteger(number) || number < 1 || number > pages()) {
      throw Object.assign(new RangeError("Choose an existing list page"), { code: "PAGE_OUT_OF_RANGE" });
    }
    paint({ pos: (number - 1) * pageSize, focus: true }, true);
  }
  function keydown(event) {
    if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented) return;
    if (event.target === go && event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      const n = Number(go.value.trim()), max = base?.length ?? options.maxNumber ?? count;
      if (!/^\d+$/.test(go.value.trim()) || !Number.isSafeInteger(n) || n < 1 || n > max) {
        surface.noteText("Enter a row from 1 to " + max + ".");
        return;
      }
      const i = base ? base[n - 1] : options.findNumber ? options.findNumber(n) : n - 1;
      if (i < 0) options.onMissingNumber?.(n);
      else goTo(i);
      return;
    }
    if (event.target === input && event.key === "Escape" && input.value) {
      event.preventDefault();
      event.stopPropagation();
      filter("");
      return;
    }
    if (event.target.matches("input,textarea,select,[contenteditable]")) return;
    const row = event.target.closest("[data-list-position]");
    if (row?.parentElement !== rows || !lastWindow) return;
    const pos = Number(row.dataset.listPosition);
    const step = Math.max(1, lastWindow.end - lastWindow.start - 1);
    const next = { ArrowDown: pos + 1, ArrowUp: pos - 1, PageDown: pos + step, PageUp: pos - step, Home: 0, End: total - 1 }[event.key];
    if (!Number.isInteger(next)) return;
    event.preventDefault();
    event.stopPropagation();
    const dest = clamp(next, total), node = getRow(dest);
    if (node && dest > lastWindow.start && dest < lastWindow.end - 1) focusRow(node);
    else paint({ pos: dest, focus: true });
  }
  const rowObserver = new ResizeObserver(schedule);
  const observer = new ResizeObserver(() => { if (!disposed) { surface.resize(); schedule(); } });
  const unregister = ref ? registerListProvider(host, () => [{ ref, page: current + 1, pages: pages(), openPage }]) : null;
  const controller = {
    get page() { return current + 1; },
    get pages() { return pages(); },
    get order() { return matches; },
    goTo, openPage,
    setSelection(index) { selectedIndex = index; schedule(); },
    refresh() { dirty = true; paint(failed ? pending || { pos: restored() } : undefined); },
    setCount(next) {
      if (count === next) return;
      const append = next > count && !matches;
      count = next;
      indexRows(state.query);
      if (append) {
        dirty = false;
        for (const row of rows.children) row.setAttribute("aria-setsize", String(options.setSize?.() ?? count));
      }
      paint();
    },
    destroy() {
      if (disposed) return;
      disposed = true;
      unregister?.();
      untrack();
      events.abort();
      observer.disconnect();
      rowObserver.disconnect();
      if (frame) cancelAnimationFrame(frame);
      delete host.dataset.continuousList;
    }
  };
  const untrack = trackList(host, controller);
  listen(host, "keydown", keydown);
  listen(category, "change", () => filter(state.query, undefined, category.value));
  listen(input, "compositionstart", () => { composing = true; });
  listen(input, "compositionend", () => { composing = false; filter(input.value); });
  listen(input, "input", event => { if (!composing && !event.isComposing) filter(input.value); });
  listen(clear, "click", () => { filter(""); input.focus({ preventScroll: true }); });
  listen(reveal, "click", () => goTo(selectedIndex));
  listen(retry, "click", () => retryFilter ? retryFilter() : paint(pending || { pos: restored() }));
  listen(root, "scroll", () => schedule(false));
  observer.observe(root);
  observer.observe(host);
  if (surface.toolsBar) observer.observe(surface.toolsBar);
  indexRows(state.query || "");
  const pos = restored();
  if (options.restore !== false && total && pos > 0) pending = { pos, inset: state.inset };
  paint();
  return controller;
}
