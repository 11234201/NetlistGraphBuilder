import { searchDesignIndex } from "../search/designSearch.js";
import { escapeAttr, escapeHtml } from "./html.js";

export function createSearchControls({ elements, getIndex, onActivate, onAdd, onChange, search = searchDesignIndex }) {
  const state = { searchQuery: "", searchResults: [], activeSearchResult: -1 };
  let pending, nextPage;
  function stop() {
    pending?.abort();
    pending = null;
    nextPage = null;
  }
  function closeSearch() {
    stop();
    elements.searchResults.hidden = true;
    state.activeSearchResult = -1;
    if (state.searchResults.some(result => result.providerObjectRef)) {
      state.searchResults = [];
      elements.searchResults.innerHTML = "";
      onChange(state);
    }
  }
  function readPage(query, cursor, index = getIndex()) {
    stop();
    const request = new AbortController();
    pending = request;
    const results = search(index, query, { cursor, signal: request.signal });
    if (!results?.then) { pending = null; return results; }
    results.then(page => {
      if (pending !== request || elements.searchInput.value !== query) return;
      pending = null;
      // A cursor belongs to the provider, revision and query that issued it.
      // Reuse the original scoped reader so it can reject a stale continuation.
      nextPage = page.nextCursor ? { cursor: page.nextCursor, index, query } : null;
      state.searchResults = page.items;
      state.activeSearchResult = page.items.length ? 0 : -1;
      onChange(state);
      if (!elements.searchResults.hidden) renderSearchResults();
    }, error => {
      if (pending !== request) return;
      pending = null;
      if (error?.name === "AbortError") elements.searchResults.hidden = true;
      else elements.searchResults.innerHTML = '<div class="search-empty">Live search unavailable. Try again.</div>';
    });
    return [];
  }
  function handleSearchInput({ openResults = true } = {}) {
    const query = elements.searchInput.value;
    state.searchQuery = query;
    state.searchResults = readPage(query, null);
    state.activeSearchResult = state.searchResults.length > 0 ? 0 : -1;
    onChange(state);
    renderSearchResults();
    if (!openResults) elements.searchResults.hidden = true;
  }

  function handleSearchKeydown(event) {
    if (event.isComposing) return;
    if (event.key === "Escape") {
      if (!elements.searchResults.hidden) event.preventDefault();
      closeSearch();
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp" && event.key !== "Enter") {
      return;
    }
    if (state.searchResults.length === 0) {
      return;
    }

    event.preventDefault();
    if (event.key === "Enter") {
      if (elements.searchResults.hidden) return;
      activateResult(state.searchResults[Math.max(0, state.activeSearchResult)]);
      return;
    }

    const direction = event.key === "ArrowDown" ? 1 : -1;
    state.activeSearchResult = (
      state.activeSearchResult + direction + state.searchResults.length
    ) % state.searchResults.length;
    renderSearchResults();
    elements.searchResults.querySelector(".search-result.is-active")?.scrollIntoView({ block: "nearest" });
  }

  function handleSearchResultClick(event) {
    if (event.target.closest("[data-search-next]")?.dataset.searchNext !== undefined && nextPage) {
      state.searchResults = readPage(nextPage.query, nextPage.cursor, nextPage.index);
      state.activeSearchResult = -1;
      onChange(state);
      renderSearchResults();
      return;
    }
    const toggle = event.target.closest("[data-search-actions]");
    if (toggle?.dataset.searchActions !== undefined) {
      const expanded = toggle.getAttribute("aria-expanded") === "true";
      for (const item of elements.searchResults.querySelectorAll("[data-search-actions]")) {
        const open = item === toggle && !expanded;
        item.setAttribute("aria-expanded", String(open));
        item.nextElementSibling.hidden = !open;
      }
      return;
    }
    const pathButton = event.target.closest("[data-search-path]");
    if (pathButton?.dataset.searchPath) {
      elements.searchResults.hidden = true;
      pathButton.dispatchEvent(new CustomEvent("show-path-add", { bubbles: true, detail: {
        side: pathButton.dataset.searchPath, result: state.searchResults[Number(pathButton.dataset.resultIndex)] } }));
      return;
    }
    const addButton = event.target.closest("[data-search-add-index]");
    if (addButton) {
      onAdd(state.searchResults[Number(addButton.dataset.searchAddIndex)]);
      return;
    }
    const button = event.target.closest("[data-search-index]");
    if (!button) {
      return;
    }
    activateResult(state.searchResults[Number(button.dataset.searchIndex)]);
  }

  function activateResult(result) {
    if (!result) return;
    if (result.providerObjectRef) closeSearch();
    else elements.searchResults.hidden = true;
    onActivate(result);
  }

  function renderSearchResults() {
    const hasQuery = elements.searchInput.value.trim() !== "";
    elements.searchClearButton.hidden = !hasQuery;
    if (!hasQuery) {
      elements.searchResults.hidden = true;
      elements.searchResults.innerHTML = "";
      return;
    }

    elements.searchResults.hidden = false;
    if (pending) {
      elements.searchResults.innerHTML = '<div class="search-empty" role="status">Searching live design…</div>';
      return;
    }
    if (state.searchResults.length === 0) {
      const hint = elements.searchInput.dataset?.searchHint || "Search by module, cell, cell type, net or port name.";
      elements.searchResults.innerHTML = `<div class="search-empty">No matches in the current search scope. ${escapeHtml(hint)}</div>`;
      return;
    }

    elements.searchResults.innerHTML = state.searchResults
      .map((result, index) => {
        const active = index === state.activeSearchResult;
        const side = result.side === "left" ? "A" : result.side === "right" ? "B" : "";
        const sideAttribute = side ? ` data-search-side="${escapeAttr(result.side)}"` : "";
        const context = result.kind === "module"
          ? result.detail
          : `${result.detail || ""}${result.moduleName ? ` / ${result.moduleName}` : ""}`;
        const addAction = result.canFocus || result.kind === "net" || ["cell", "expression"].includes(result.target?.kind)
          ? `<button class="search-result-add" type="button" data-search-add-index="${escapeAttr(index)}" title="Add ${escapeAttr(result.label)} to Focused roots">Add to Focused</button>`
          : "";
        return `<div class="search-result${active ? " is-active" : ""}"${sideAttribute} role="listitem" aria-current="${active}" title="${escapeAttr(result.label)}">
          <button class="search-result-main"${sideAttribute} type="button" data-search-index="${escapeAttr(index)}">
            <span class="search-result-kind">${escapeHtml(side ? `${side} · ${result.kind}` : result.kind)}</span>
            <span class="search-result-label">${escapeHtml(result.label)}</span>
            <span class="search-result-context">${escapeHtml(context)}</span>
          </button>
          ${result.providerObjectRef || result.kind === "module" && !addAction ? "" : `<button class="search-action-toggle" type="button" data-search-actions="${index}" aria-expanded="false" aria-controls="search-actions-${index}" aria-label="Add ${escapeAttr(result.label)} to a view">Add…</button>
          <div class="search-row-actions" id="search-actions-${index}" hidden>${addAction}${result.kind === "module" ? "" : `<button type="button" data-search-path="starts" data-result-index="${index}">Add as start</button><button type="button" data-search-path="ends" data-result-index="${index}">Add as end</button>`}</div>`}
        </div>`;
      })
      .join("");
    if (nextPage)
      elements.searchResults.insertAdjacentHTML("beforeend", '<button type="button" class="mini-button" data-search-next>Next results</button>');
  }

  function clearSearch() {
    stop();
    elements.searchInput.value = "";
    state.searchQuery = "";
    state.searchResults = [];
    state.activeSearchResult = -1;
    onChange(state);
    renderSearchResults();
  }
  return { handleSearchInput, handleSearchKeydown, handleSearchResultClick, clearSearch, closeSearch };
}
