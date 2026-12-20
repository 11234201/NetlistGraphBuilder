import { mountContinuousList } from "./continuous_list.js";
import { registerDisclosureProvider, registerListProvider } from "./list_registry.js";

// A folded field table has no mounted rows. Its existing Inspector command
// expands the section synchronously and continues against the real list.
function bindFields(container, list, mark, position) {
  const section = container.closest("[data-aig-ci-input]");
  const toggle = section.querySelector("[data-aig-ci-toggle]");
  const setOpen = open => { if (section.isConnected && open === list.folded) toggle.click(); };
  const disclosure = registerDisclosureProvider(section, () => [{ ref: "aigCiFields", open: !list.folded, setOpen }]);
  const pages = mark.pages ?? Math.ceil(list.count / list.pageSize);
  const page = Math.min(pages, (mark.page ?? list.page ?? 0) + 1);
  const provider = list.folded && registerListProvider(section, () => [{ ref: list.ref, page, pages,
    openPage(number) {
      if (!section.isConnected) return;
      setOpen(true);
      position(list.id, { page: number });
    }
  }]);
  return () => { disclosure(); if (provider) provider(); };
}

// Legacy Source queries use the longer of two independent groups. A request
// for a page the active group lacks can still be answered by its sibling.
function bindSources(host, entries, anchor) {
  let active = anchor || entries[0];
  const section = host.querySelector('[data-aig-inspector-content="source"]');
  const remove = registerListProvider(section, () => [{
    ref: "inspector", page: active.controller.page, pages: Math.max(...entries.map(item => item.controller.pages)),
    openPage(number) {
      if (active.controller.pages < number) active = entries.find(item => item.controller.pages >= number);
      active.controller.openPage(number);
    }
  }]);
  entries[0].dispose = remove;
  for (const entry of entries) {
    entry.activate = () => { active = entry; };
    entry.active = () => active === entry;
  }
}

// These bookmarks stay in the mounted workbench. Only the logical page is
// projected back to the existing panel fields for an eventual archive.
export function createAigListViews({ readPanels, clearFilter, reportFailure }) {
  const bookmarks = new Map(), mounted = new Map();

  function prepare(target) {
    for (const [id, mark] of bookmarks) {
      if ((mark.analysis && mark.scope !== target.scope) ||
        (mark.owner && mark.criteria !== target[mark.owner])) bookmarks.delete(id);
    }
  }
  function bookmark(list, target) {
    let mark = bookmarks.get(list.id);
    if (!mark || mark.criteria !== list.criteria) {
      const owner = list.related ? (target.resultId ? "resultId" : "objectId")
        : list.ref === "analysis-details" ? "resultId" : list.owner;
      const state = list.ref === "analysis-results" && mark ? { query: mark.state.query } : {};
      mark = { criteria: list.criteria, filter: list.filter, state, owner,
        analysis: list.ref.startsWith("analysis-"), scope: target.scope };
      bookmarks.set(list.id, mark);
    } else if (mark.filter !== list.filter) {
      if (!mark.filter) mark.beforeFilter = mark.state;
      mark.state = !list.filter && mark.beforeFilter ? mark.beforeFilter : { index: 0 };
      if (!list.filter) delete mark.beforeFilter;
      mark.filter = list.filter;
    }
    return mark;
  }

  function projectPage(list, mark, page) {
    const { analysis, navigator, inspector } = readPanels();
    // Built-in text filters are transient. The old archive always refers
    // to the unfiltered sequence, unlike the UI command's current page.
    const original = Math.floor((mark.state.index + (list.archiveOffset || 0)) / list.pageSize);
    if (list.ref === "navigator") navigator.page = page;
    else if (list.ref === "inspector") inspector.page = original;
    else if (list.ref === "analysis-results") analysis.page = original;
    else if (list.ref === "analysis-details") {
      if (analysis.detailSection && analysis.detailSection !== list.section) {
        (analysis.detailPages ??= {})[list.section] = original;
      } else analysis.detailPage = original;
    } else if (list.related) {
      const field = mark.owner === "resultId" ? "resultRelatedPages" : "objectRelatedPages";
      (analysis[field] ??= {})[list.category] = original;
    }
  }

  function position(id, { page, index, key, resume, focus = false } = {}) {
    const current = mounted.get(id);
    if (!current?.controller) return;
    current.activate?.();
    if (resume) {
      if (current.mark.empty) {
        const filter = current.container.querySelector("[data-list-filter]");
        filter?.scrollIntoView({ block: "center" });
        filter?.focus({ preventScroll: true });
        return;
      }
      index = current.mark.state.index ?? 0;
    }
    if (page != null) return current.controller.openPage(page);
    const target = key === undefined ? index ?? current.list.selectedIndex : current.list.findKey?.(key);
    if (target >= 0) current.controller.goTo(target, { focus });
  }
  function attach(host, lists, target) {
    const entries = lists.map(list => ({ host, list, mark: bookmark(list, target) }));
    // Sibling sections share one scrollport. Only its last visible anchor
    // may move the viewport, including when a union adds new related rows.
    const anchor = entries.find(({ list, mark }) => !list.folded && (!mark.owner || mark.visible) && mark.state.index > 0) ??
      entries.find(({ list, mark }) => !list.folded && list.page > 0 && mark.state.index == null);
    if (entries[0]?.list.sourceGroup) bindSources(host, entries, anchor);
    for (const record of entries) {
      const { list, mark } = record;
      const container = host.querySelector(`[data-aig-list="${list.id}"]`);
      record.container = container;
      mounted.set(list.id, record);
      if (list.disclosure) record.dispose = bindFields(container, list, mark, position);
      if (list.folded) continue;
      function onError({ error, ref: _ref, ...range }) {
        if (mounted.get(list.id) !== record || mark.failed) return;
        mark.failed = true;
        reportFailure(error, { list: list.id, group: list.ref, ...range,
          objectId: target.objectId, resultId: target.resultId });
      }
      const defer = list.id.startsWith("connections-") && list.count > list.pageSize;
      record.controller = mountContinuousList(container, {
        ...list, ref: list.sourceGroup ? undefined : list.ref, state: mark.state, onError, restore: anchor === record,
        ...(defer && { deferFirstPaint:true, scrollRoot:host }),
        onRange({ start, total }) {
          mark.failed = false;
          mark.visible = start > 0 && start < total;
          mark.empty = !total;
          mark.pages = Math.max(1, Math.ceil(total / list.pageSize));
          if (record.activate && mark.visible && !record.active()) {
            record.activate();
            if (mark.state.index != null) projectPage(list, mark, mark.page);
          }
        },
        onPage(page) {
          if (mounted.get(list.id) !== record) return;
          mark.page = page;
          if (!record.active || record.active()) projectPage(list, mark, page);
        },
        onMissingNumber(number) {
          clearFilter(list.filterField);
          position(list.id, { index: number - 1, focus: true });
        }
      });
    }
    return !!anchor;
  }
  function detach(host) {
    for (const [id, record] of mounted) {
      if (host && record.host !== host) continue;
      mounted.delete(id);
      record.dispose?.();
      record.controller?.destroy();
    }
  }
  return { prepare, attach, detach, position, resetCi() { bookmarks.delete("ci-fields"); },
    reset() { detach(); bookmarks.clear(); } };
}
