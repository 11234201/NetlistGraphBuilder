import { designSearchWindow } from "../search/designSearch.js";
import { escapeAttr, escapeHtml } from "./html.js";
import { createQueryList } from "./query_list.js";
import { createQueryStream } from "./query_stream.js";

export function createSearchControls({ elements, getIndex, onActivate, onAdd, onChange,
    search = (index, query) => designSearchWindow(index, query) }) {
  const { searchResults: host, searchInput: input } = elements;
  const state = { searchQuery: "", searchResults: [], activeSearchResult: -1 };
  let request, results, expanded = -1, live = false, reopen = false, lastFailure;
  let returningFocus = false;
  const list = createQueryList({ host, label: "Search results", estimate: 48, renderRow, empty, onVisible,
    onFailure: (error, start, end) => report(error, { start, end }) });

  function empty() {
    const hint = input.dataset?.searchHint || "Search by module, cell, cell type, net or port name.";
    return '<div class="search-empty">No matches in the current search scope. ' + escapeHtml(hint) + '</div>';
  }
  function report(error, bounds = {}) {
    try {
      if (lastFailure?.query === request?.query && lastFailure?.version === request?.scope?.version) return;
      lastFailure = { query: request?.query, version: request?.scope?.version };
      request?.scope?.reportFailure?.(error, { ...results?.context, operation: "search.results",
        code: "search.results-unavailable", retainedPreviousView: true, ...bounds });
    } catch { /* Diagnostics cannot replace the original search failure. */ }
  }
  function current(owner = request) {
    return owner && request === owner && owner.query === input.value && owner.scope?.current?.() !== false &&
      results?.current?.() !== false;
  }
  function stop() {
    const previous = request;
    request = null;
    previous?.unobserve?.();
    previous?.controller.abort();
    results?.destroy?.();
    results = null;
    list.clear();
    expanded = -1;
    state.searchResults = [];
    state.activeSearchResult = -1;
    input.removeAttribute?.("aria-activedescendant");
  }
  function closeSearch() {
    reopen = !live && Boolean(results?.length);
    host.hidden = true;
    lastFailure = null;
    stop();
    onChange(state);
  }
  function dismissSearch() {
    if (host.hidden) return;
    closeSearch();
    returningFocus = true;
    try { input.focus?.({ preventScroll: true }); }
    finally { returningFocus = false; }
  }
  input.addEventListener?.("focus", () => { if (!returningFocus) handleSearchInput(); });
  host.addEventListener?.("workbench-close-search", dismissSearch);
  host.addEventListener?.("focusin", event => {
    const target = event.target, row = target.closest?.(".search-result");
    if (!row || !current()) return;
    const index = Number(row.dataset.listIndex), owner = request;
    highlight(index);
    // Tab scrolls only the focused button into view, sometimes under the
    // list footer. Finish the current list paint before revealing its row.
    if (target.matches?.(":focus-visible")) queueMicrotask(() => {
      if (!host.hidden && host.ownerDocument?.activeElement === target && current(owner)) list.reveal(index);
    });
  });
  // A buffered row can retain DOM focus after a wheel gesture. Intercept
  // its native button activation before the list handles row navigation.
  host.addEventListener?.("keydown", event => {
    if (event.isComposing || event.defaultPrevented || host.hidden) return;
    const row = event.target.closest?.(".search-result");
    if (!row && event.target !== host.firstElementChild) return;
    const range = list.visible;
    if (row && inRange(range, Number(row.dataset.listIndex))) return;
    const forward = event.key === "ArrowDown" || event.key === "PageDown";
    const backward = event.key === "ArrowUp" || event.key === "PageUp";
    if (event.key !== "Enter" && event.key !== " " &&
      (!(forward || backward) || event.altKey || event.ctrlKey || event.metaKey)) return;
    event.preventDefault();
    if (!current()) { closeSearch(); return; }
    if ((forward || backward) && range && range.end > range.start) {
      list.goTo(forward ? range.start : range.end - 1, true);
    }
  }, true);
  // Remote navigation can hide the popup without moving the browser focus.
  const Observer = host.ownerDocument?.defaultView?.MutationObserver;
  if (Observer) new Observer(() => {
    if (request && host.hidden) closeSearch();
  }).observe(host, { attributes: true, attributeFilter: ["hidden"] });
  input.addEventListener?.("compositionend", () => queueMicrotask(() => {
    if (input.ownerDocument?.activeElement === input && request?.query !== input.value) handleSearchInput();
  }));
  function publish(rows, changed) {
    results = rows;
    state.searchResults = rows;
    if (rows.length && !request.started) {
      request.started = true;
      state.activeSearchResult = 0;
    }
    onChange(state);
    list.update(rows, changed);
    if (!rows.retryable && !rows.loading && !host.querySelector?.(".list-note:not([hidden])")) lastFailure = null;
  }
  function handleSearchInput({ openResults = true, isComposing = false } = {}) {
    if (isComposing) { closeSearch(); return; }
    stop();
    const query = input.value;
    state.searchQuery = query;
    elements.searchClearButton.hidden = !query.trim();
    host.hidden = !query.trim() || !openResults;
    reopen = false;
    live = false;
    if (host.hidden) { onChange(state); return; }
    host.scrollTop = 0;
    const owner = request = { controller: new AbortController(), query };
    try {
      owner.scope = getIndex();
      owner.unobserve = owner.scope?.observe?.(() => {
        if (owner.checking) return;
        owner.checking = true;
        queueMicrotask(() => {
          owner.checking = false;
          if (owner === request && !current(owner)) closeSearch();
        });
      });
      const index = owner.scope?.readIndex ? owner.scope.readIndex() : owner.scope;
      const first = search(index, query, { cursor: null, signal: owner.controller.signal, window: true });
      if (!first?.then) { publish(first); return; }
      live = true;
      // The exact scoped reader that issued the cursor must process every
      // continuation. The Provider logs query failures at its own boundary.
      let initial = true;
      const stream = createQueryStream({
        current: () => current(owner) && !host.hidden,
        onChange: publish, onCancel: closeSearch,
        onPartial: (error, loaded) => owner.scope?.reportFailure?.(error, {
          operation: "search.results", code: "search.results-partial", loaded, outcome: "partial"
        }, "warning"),
        read(cursor, signal) {
          if (initial) { initial = false; return first; }
          return search(index, query, { cursor, signal, window: true });
        }
      });
      stream.resume();
    } catch (error) {
      report(error);
      if (request === owner) {
        host.innerHTML = '<div class="search-empty">Search unavailable. <button type="button" class="mini-button" data-query-restart>Retry</button></div>';
        onChange(state);
      }
    }
  }

  function highlight(index) {
    const previous = state.activeSearchResult;
    state.activeSearchResult = index;
    const row = index >= 0 && host.querySelector?.("#search-result-" + index);
    if (row) input.setAttribute?.("aria-activedescendant", row.id);
    else input.removeAttribute?.("aria-activedescendant");
    if (previous === index) return;
    const old = previous >= 0 && host.querySelector?.("#search-result-" + previous);
    if (old) {
      old.classList.remove("is-active");
      old.setAttribute("aria-current", "false");
    }
    if (row) {
      row.classList.add("is-active");
      row.setAttribute("aria-current", "true");
    }
  }
  function inRange(range, index) {
    return range && index >= range.start && index < range.end;
  }
  function onVisible(range) {
    const index = state.activeSearchResult;
    highlight(inRange(range, index) ? index : -1);
  }
  function handleSearchKeydown(event) {
    if (event.isComposing) return;
    if (event.key === "Escape") {
      if (!host.hidden) event.preventDefault();
      dismissSearch();
      return;
    }
    const key = event.key, arrow = key === "ArrowDown" || key === "ArrowUp";
    if (host.hidden && reopen && arrow) { handleSearchInput(); return; }
    if (host.hidden || !results?.length || event.altKey || event.ctrlKey || event.metaKey) return;
    if (!current()) { closeSearch(); return; }
    const range = list.visible;
    const active = state.activeSearchResult;
    const visible = inRange(range, active);
    if (key === "Enter") {
      event.preventDefault();
      if (visible && (!host.ownerDocument || input.hasAttribute("aria-activedescendant"))) activateResult(results.at(active));
      return;
    }
    // Leave Home and End in the editable query unless the list has focus.
    if (!arrow && !["PageUp", "PageDown"].includes(key)) return;
    event.preventDefault();
    if (!range || range.end <= range.start) return;
    const step = arrow ? 1 : list.step;
    const movement = key === "ArrowDown" || key === "PageDown" ? step : -step;
    const index = visible ? Math.min(results.length - 1, Math.max(0, active + movement))
      : movement > 0 ? range.start : range.end - 1;
    list.reveal(index);
    highlight(index);
    results.show?.(index, index + 1);
  }

  function handleSearchResultClick(event) {
    const target = event.target;
    if (host.contains && !host.contains(target)) return;
    if (target.closest("[data-query-restart]")?.dataset.queryRestart !== undefined) { handleSearchInput(); return; }
    if (!current()) { closeSearch(); return; }
    if (target.closest("[data-query-resume]")?.dataset.queryResume !== undefined) { list.resume(); return; }
    // Space can start on a visible button and finish after it leaves view.
    const row = event.detail === 0 && target.closest(".search-result");
    if (row && !inRange(list.visible, Number(row.dataset.listIndex))) return;
    const toggle = target.closest("[data-search-actions]");
    if (toggle?.dataset.searchActions !== undefined) {
      const index = Number(toggle.dataset.searchActions);
      expanded = expanded === index ? -1 : index;
      for (const item of host.querySelectorAll("[data-search-actions]")) {
        const open = Number(item.dataset.searchActions) === expanded;
        item.setAttribute("aria-expanded", String(open));
        item.nextElementSibling.hidden = !open;
      }
      return;
    }
    const path = target.closest("[data-search-path]");
    if (path?.dataset.searchPath) {
      const result = results.at(Number(path.dataset.resultIndex));
      if (result) {
        path.dispatchEvent(new CustomEvent("show-path-add", { bubbles: true, detail: { side: path.dataset.searchPath, result } }));
        closeSearch();
      }
      return;
    }
    const add = target.closest("[data-search-add-index]");
    if (add?.dataset.searchAddIndex !== undefined) {
      const result = results.at(Number(add.dataset.searchAddIndex));
      if (result) onAdd(result);
      return;
    }
    const button = target.closest("[data-search-index]");
    if (button) activateResult(results.at(Number(button.dataset.searchIndex)));
  }

  function activateResult(result) {
    if (!result) return;
    closeSearch();
    onActivate(result);
  }

  function renderRow(index, result) {
    const active = index === state.activeSearchResult;
    const side = result.side === "left" ? "A" : result.side === "right" ? "B" : "";
    const sideAttribute = side ? ` data-search-side="${escapeAttr(result.side)}"` : "";
    const context = result.kind === "module"
      ? result.detail
      : `${result.detail || ""}${result.moduleName ? ` / ${result.moduleName}` : ""}`;
    const addAction = result.canFocus || result.kind === "net" || ["cell", "expression"].includes(result.target?.kind)
      ? `<button class="search-result-add" type="button" data-search-add-index="${escapeAttr(index)}" title="Add ${escapeAttr(result.label)} to Focused roots">Add to Focused</button>`
      : "";
    return `<div id="search-result-${index}" class="search-result${active ? " is-active" : ""}"${sideAttribute} role="listitem" aria-posinset="${index + 1}" aria-setsize="${results.more || results.loading ? -1 : results.length}" aria-current="${active}" title="${escapeAttr(result.label)}">
      <button class="search-result-main"${sideAttribute} type="button" data-search-index="${escapeAttr(index)}">
        <span class="search-result-kind">${escapeHtml(side ? `${side} · ${result.kind}` : result.kind)}</span>
        <span class="search-result-label">${escapeHtml(result.label)}</span>
        <span class="search-result-context">${escapeHtml(context)}</span>
      </button>
      ${result.providerObjectRef || result.kind === "module" && !addAction ? "" : `<button class="search-action-toggle" type="button" data-search-actions="${index}" aria-expanded="${expanded === index}" aria-controls="search-actions-${index}" aria-label="Add ${escapeAttr(result.label)} to a view">Add…</button>
      <div class="search-row-actions" id="search-actions-${index}"${expanded === index ? "" : " hidden"}>${addAction}${result.kind === "module" ? "" : `<button type="button" data-search-path="starts" data-result-index="${index}">Add as start</button><button type="button" data-search-path="ends" data-result-index="${index}">Add as end</button>`}</div>`}
    </div>`;
  }

  function clearSearch() {
    lastFailure = null;
    input.value = "";
    handleSearchInput();
  }
  return { handleSearchInput, handleSearchKeydown, handleSearchResultClick, clearSearch, closeSearch };
}
