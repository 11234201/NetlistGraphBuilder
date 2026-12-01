import { defaultPathReportSort, projectPathReport, copyPathReport } from "./show_path_report_model.js";
import { renderPathReport, renderPathReportRows, renderPathReportDetail, PATH_REPORT_ROW_HEIGHT, pathReportRowKey } from "./show_path_report.js";

const OVERSCAN = 4;
const rowKey = (row) => row ? pathReportRowKey(row) : null;

// Presentation state belongs to this report, never to the graph or a saved session.
export function createPathReportView({ host, report, button, onFailure, onLocate }) {
  const win = host.ownerDocument?.defaultView;
  let state, entries, entrySource, projection, filter = "", sort, selectedId, selectedIndex = -1;
  let list, items, detail, count, filterInput, sortInput, frame = null, observer;
  let start = -1, end = -1, expanded = false, generation = 0, scrollFailed = false;

  function fail(error, operation, owner = state?.current) { onFailure(error, operation, owner); }
  function cancelFrame() {
    generation++;
    if (frame != null) win?.cancelAnimationFrame?.(frame);
    frame = null;
  }
  function getWindow() {
    const height = list?.clientHeight || 360;
    const first = Math.max(0, Math.floor((list?.scrollTop || 0) / PATH_REPORT_ROW_HEIGHT) - OVERSCAN);
    const size = Math.ceil(height / PATH_REPORT_ROW_HEIGHT) + OVERSCAN * 2;
    const from = Math.min(first, Math.max(0, projection.rows.length - 1));
    return { start: from, end: Math.min(projection.rows.length, from + size) };
  }
  function paint(force = false) {
    if (!projection || !items) return;
    const window = getWindow();
    if (!force && start === window.start && end === window.end) return;
    const html = renderPathReportRows({ ...state, rows: projection.rows.slice(window.start, window.end),
      offset: window.start, selectedId, total: projection.rows.length, button });
    items.innerHTML = html || '<p class="path-report-empty">No matching objects.</p>';
    if (items.style) {
      items.style.paddingTop = `${window.start * PATH_REPORT_ROW_HEIGHT}px`;
      items.style.paddingBottom = `${(projection.rows.length - window.end) * PATH_REPORT_ROW_HEIGHT}px`;
    }
    start = window.start; end = window.end;
    // The active descendant must refer to a mounted option, even after manual scrolling.
    if (selectedIndex >= start && selectedIndex < end) list?.setAttribute?.("aria-activedescendant", `path-report-row-${selectedIndex}`);
    else list?.removeAttribute?.("aria-activedescendant");
  }
  function schedulePaint() {
    if (frame != null || scrollFailed || !state) return;
    const owner = state.current, ticket = generation;
    frame = win?.requestAnimationFrame?.(() => {
      frame = null;
      if (ticket !== generation) return;
      try { paint(); }
      catch (error) { scrollFailed = true; fail(error, "show-path.report-scroll", owner); }
    }) ?? null;
  }
  function drawDetail() {
    if (detail) detail.innerHTML = renderPathReportDetail({ ...state, row: projection.rows[selectedIndex],
      index: selectedIndex, button });
  }
  function describeCount() {
    if (!count) return;
    const total = state.section === "starts" ? state.current.path.startCount
      : state.section === "ends" ? state.current.path.endCount : projection.total;
    count.textContent = `${projection.rows.length} matching / ${projection.total} reported` +
      (total > projection.total ? ` / ${total} total (truncated)` : "") +
      (projection.unknownCount ? ` · ${projection.unknownCount} unknown` : "") +
      (projection.unreachableCount ? ` · ${projection.unreachableCount} unreachable` : "");
  }
  function select(index, reveal = false) {
    if (!projection?.rows.length) return;
    selectedIndex = Math.max(0, Math.min(projection.rows.length - 1, index));
    selectedId = rowKey(projection.rows[selectedIndex]);
    if (reveal && list) {
      const top = selectedIndex * PATH_REPORT_ROW_HEIGHT, bottom = top + PATH_REPORT_ROW_HEIGHT;
      if (top < list.scrollTop) list.scrollTop = top;
      else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
    }
    paint(true); drawDetail();
  }
  function rebuild() {
    // Construct the next projection before replacing a usable report on failure.
    const next = projectPathReport({ entries, section: state.section, sourceLevels: state.sourceLevels, sort, filter });
    projection = next;
    selectedIndex = next.rows.findIndex((row) => rowKey(row) === selectedId);
    if (selectedIndex < 0) selectedIndex = next.rows.length ? 0 : -1;
    selectedId = rowKey(next.rows[selectedIndex]);
    if (list) list.scrollTop = 0;
    scrollFailed = false; start = end = -1;
  }
  function changeProjection(event, kind) {
    const previous = { filter, sort, projection, selectedId, selectedIndex, start, end,
      scrollTop: list?.scrollTop || 0, items: items?.innerHTML, detail: detail?.innerHTML, count: count?.textContent,
      paddingTop: items?.style?.paddingTop, paddingBottom: items?.style?.paddingBottom,
      active: list?.getAttribute?.("aria-activedescendant"), scrollFailed };
    try {
      if (kind === "filter") filter = event.target.value;
      else sort = event.target.value;
      rebuild(); describeCount(); paint(true); drawDetail();
    } catch (error) {
      // DOM indices and the action array must remain the same revision, even if
      // formatting or a DOM sink fails after the new projection was computed.
      ({ filter, sort, projection, selectedId, selectedIndex, start, end, scrollFailed } = previous);
      event.target.value = kind === "filter" ? filter : sort;
      try {
        if (items) items.innerHTML = previous.items;
        if (detail) detail.innerHTML = previous.detail;
        if (count) count.textContent = previous.count;
        if (items?.style) { items.style.paddingTop = previous.paddingTop; items.style.paddingBottom = previous.paddingBottom; }
        if (list) {
          list.scrollTop = previous.scrollTop;
          if (previous.active) list.setAttribute?.("aria-activedescendant", previous.active);
          else list.removeAttribute?.("aria-activedescendant");
        }
      } catch { /* Restoration must never replace the original failure. */ }
      fail(error, "show-path.report-" + kind);
    }
  }
  const filterChanged = (event) => changeProjection(event, "filter");
  const sortChanged = (event) => changeProjection(event, "sort");
  async function keydown(event) {
    const steps = { ArrowDown: 1, ArrowUp: -1, PageDown: Math.max(1, Math.floor((list.clientHeight || 360) / PATH_REPORT_ROW_HEIGHT)),
      PageUp: -Math.max(1, Math.floor((list.clientHeight || 360) / PATH_REPORT_ROW_HEIGHT)) };
    const owner = state.current;
    try {
      if (Object.hasOwn(steps, event.key)) { event.preventDefault(); select(selectedIndex + steps[event.key], true); }
      else if (event.key === "Home" || event.key === "End") {
        event.preventDefault(); select(event.key === "Home" ? 0 : projection.rows.length - 1, true);
      } else if (event.key === "Enter") {
        event.preventDefault();
        const row = projection.rows[selectedIndex];
        if (row && owner.visible(row.displayId)) await onLocate(row, owner);
      }
    } catch (error) { fail(error, "show-path.report-keyboard", owner); }
  }
  function bind() {
    list = host.querySelector?.(".path-report-list"); items = host.querySelector?.(".path-report-items");
    detail = host.querySelector?.(".path-report-detail"); count = host.querySelector?.("[data-path-count]");
    filterInput = host.querySelector?.("[data-path-filter]"); sortInput = host.querySelector?.("[data-path-sort]");
    filterInput?.addEventListener?.("input", filterChanged);
    sortInput?.addEventListener?.("change", sortChanged);
    list?.addEventListener?.("scroll", schedulePaint, { passive: true });
    list?.addEventListener?.("keydown", keydown);
    observer?.disconnect();
    if (win?.ResizeObserver && list) { observer = new win.ResizeObserver(schedulePaint); observer.observe(list); }
    describeCount(); paint(true);
  }
  function setExpanded(value) {
    expanded = value;
    report.classList?.toggle("path-report-expanded", expanded);
    const toggle = host.querySelector?.('[data-path-action="expand-report"]');
    if (toggle) { toggle.textContent = expanded ? "Restore" : "Expand"; toggle.setAttribute?.("aria-expanded", String(expanded)); }
    schedulePaint();
  }
  report.addEventListener?.("keydown", (event) => {
    if (event.key === "Escape" && expanded) {
      event.preventDefault(); event.stopPropagation(); setExpanded(false);
      host.querySelector?.('[data-path-action="expand-report"]')?.focus?.();
    }
  });
  function clear() {
    cancelFrame(); observer?.disconnect();
    state = entries = entrySource = projection = null; list = items = detail = count = null;
    filter = ""; selectedId = null; selectedIndex = -1;
    setExpanded(false);
  }
  return {
    update(next) {
      try {
        const changedScope = state?.current.scope !== next.current.scope;
        const changedPath = state?.current.path !== next.current.path;
        const changedSection = state?.section !== next.section;
        const changedSource = state?.sourceLevels !== next.sourceLevels;
        const nextEntries = next.section === "levels" ? next.current.path.levels
          : next.section === "boundaries" ? next.current.boundaries : next.current.path[next.section];
        const changedEntries = entrySource !== nextEntries;
        const changedGraph = state?.current.graph !== next.current.graph;
        if (!changedScope && !changedPath && !changedSection && !changedSource && !changedEntries && !changedGraph && projection) {
          state = next;
          return projection.rows;
        }
        const previousScroll = list?.scrollTop || 0;
        if (changedScope || changedPath || changedSection) {
          filter = ""; sort = defaultPathReportSort(next.section); selectedId = null;
        }
        if (changedScope) setExpanded(false);
        cancelFrame(); state = next;
        // Cache the collection independently of DOM repaint and workspace selection.
        if (changedEntries) {
          entries = Array.isArray(nextEntries) ? nextEntries : [...nextEntries.values()];
          entrySource = nextEntries;
        }
        const shouldRebuild = changedScope || changedPath || changedSection || changedSource || changedEntries || !projection;
        if (shouldRebuild) rebuild();
        const initialRows = projection.rows.slice(0, 14);
        host.innerHTML = renderPathReport({ ...state, rows: initialRows, selectedId, selectedIndex,
          count: projection.rows.length, total: projection.total, filter, sort, expanded, button });
        bind();
        if (list) list.scrollTop = shouldRebuild ? 0 : previousScroll;
        paint(true); drawDetail();
        return projection.rows;
      } catch (error) {
        // A failed new report must never leave the old action indices paired
        // with a different query or document. Keep the canvas; retire the UI.
        clear(); report.hidden = true;
        throw error;
      }
    },
    clear,
    select(index) { select(index); list?.focus?.({ preventScroll: true }); },
    toggleExpanded() { setExpanded(!expanded); },
    get rows() { return projection?.rows || []; },
    get owner() { return state?.current; },
    copy() {
      return copyPathReport({ rows: projection.rows, section: state.section, sourceLevels: state.sourceLevels,
        truncated: Boolean(state.current.path.endpointsTruncated), total: projection.total });
    },
    showIndex(index) { select(index, true); }
  };
}
