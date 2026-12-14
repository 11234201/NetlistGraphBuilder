import { bindInspectionPages, clampInspectionPage, focusInspectionPage } from "./inspection_paging.js";

function listIn(panel, group) {
  return [...panel.querySelectorAll("[data-inspection-list]")].find(list => list.dataset.inspectionList === group);
}

function rowKey(row) {
  if (!row) return null;
  return JSON.stringify([row.key, row.direction, row.pin, row.net, row.netTarget?.name, row.requestedRange,
    row.sourceRange, row.sequenceIndex, row.terminalId, row.bitDetails?.length,
    row.peerTargets?.length, row.peerTargets?.[0], row.peerTargets?.at(-1)]);
}

export function bindInspectionLists(container, { render, totals, connectionAt, onFailure }) {
  const status = container.querySelector?.("[data-inspector-summary]")?.querySelector?.("[data-inspector-copy-status]");
  const failures = new Set();
  const message = "Could not display this list.";
  let failedList;
  function targetKey(group) {
    const [kind, index, bit] = group.split(":");
    const row = connectionAt(Number(index));
    return rowKey(kind === "bit-peers" ? row?.bitDetails?.[Number(bit)] : row);
  }

  for (const tab of ["connections", "attributes", "analysis"]) {
    const panel = container.querySelector?.("[data-object-" + tab + "]");
    if (!panel?.querySelector || !panel.addEventListener) continue;
    const pins = panel.querySelector("[data-inspector-pin-details]");
    const inference = panel.querySelector("[data-inspector-inference-details]");
    let state, pages = {}, expanded = new Map(), targets = new Map(), active = false;

    function savePage(group, page) {
      if (!page) {
        delete pages[group];
        targets.delete(group);
        return;
      }
      pages[group] = page;
      if (/^(peers|nets|bit-peers|connection-bits):/.test(group)) targets.set(group, targetKey(group));
    }

    // Remember the clamped page after a refresh, even if the list grows again.
    function syncPages(root) {
      for (const list of root.querySelectorAll("[data-inspection-list]")) {
        const group = list.dataset.inspectionList;
        if (!pages[group]) continue;
        const pager = list.querySelector?.(":scope > [data-current-page]");
        if (list.hasChildNodes()) savePage(group, Number(pager?.dataset.currentPage || 1) - 1);
      }
    }

    function attempt(group, operation, remote = false) {
      if (panel.isConnected === false) return;
      const key = tab + "/" + group;
      try {
        operation();
        failures.delete(key);
        if (failedList === key) {
          if (status?.textContent === message) status.textContent = "";
          failedList = null;
        }
      } catch (error) {
        if (remote) throw error;
        if (error?.name === "AbortError" || error?.code === "CANCELLED") return;
        if (!failures.has(key)) {
          failures.add(key);
          try { onFailure?.({ error, operation: "netlist.inspector.list", code: "netlist.inspector-list-unavailable",
            tab, group, outcome: "selection retained" }); } catch { /* The list remains usable without diagnostics. */ }
        }
        failedList = key;
        if (status) status.textContent = message;
      }
    }
    function remember(disclosure) {
      const index = Number(disclosure.dataset.connectionBitDetails);
      if (disclosure.open) expanded.set(index, rowKey(connectionAt(index)));
      else expanded.delete(index);
      return index;
    }
    function changePage(list, page, remote = false) {
      if (!list || !Number.isInteger(page) || page < 0) return;
      const group = list.dataset.inspectionList;
      attempt(group, () => {
        for (const disclosure of list.querySelectorAll?.("[data-connection-bit-details]") || []) remember(disclosure);
        const direction = Math.sign(page - (pages[group] || 0));
        render(list, group, tab, { ...pages, [group]: page }, expanded);
        savePage(group, page);
        const updated = list.isConnected === false ? listIn(panel, group) : list;
        focusInspectionPage(panel, updated, group.startsWith("attributes:") ? 0 : direction);
      }, remote);
    }

    function mountLists() {
      for (const list of panel.querySelectorAll("[data-deferred-list]")) {
        const disclosure = list.closest("details");
        const visible = active && (!disclosure || disclosure.open);
        if (list.dataset.pinList !== undefined) {
          list.closest("[data-pin-table-host]").toggleAttribute("data-inspector-signals", visible);
          if (visible) list.dataset.inspectionList = "pin-signals";
          else delete list.dataset.inspectionList;
        }
        if (!visible) {
          if (list.hasChildNodes()) list.replaceChildren();
        } else if (!list.hasChildNodes()) {
          const group = list.dataset.inspectionList;
          attempt(group || "inference", () => render(list, group, tab, pages, expanded));
        }
      }
    }

    function restorePages() {
      for (const [index, key] of expanded) {
        if (rowKey(connectionAt(index)) !== key) expanded.delete(index);
      }
      for (const [group, key] of targets) {
        if (targetKey(group) !== key) savePage(group, 0);
      }
      for (const group of Object.keys(pages)) {
        if (Object.hasOwn(totals, group)) savePage(group, clampInspectionPage(totals[group] || 0, pages[group]));
      }
      if (!Object.keys(pages).length && !expanded.size) return;
      // Rendering the owning list restores its child pages and disclosures.
      for (const list of panel.querySelectorAll("[data-inspection-list]")) {
        const group = list.dataset.inspectionList;
        if (group === "pin-signals" || group.startsWith("attributes:") || list.parentElement?.closest("[data-inspection-list]")) continue;
        if (pages[group] || group === "connections" || group === "expression-drivers" || group === "bus-mapping") {
          attempt(group, () => render(list, group, tab, pages, expanded));
        }
      }
    }

    bindInspectionPages(panel, changePage, (next, visible) => {
      active = visible;
      if (state !== next) {
        state = next;
        pages = state.pages ??= Object.create(null);
        expanded = state.expanded ??= new Map();
        targets = state.targets ??= new Map();
        if (pins) pins.open = state.pinsOpen ?? true;
        restorePages();
      }
      mountLists();
      if (active && targets.size) syncPages(panel);
    });
    const parent = panel.querySelector("[data-inspection-parent]");
    parent?.addEventListener("click", () => focusInspectionPage(panel, panel.querySelector(".hierarchy-connection-section")));
    panel.addEventListener("toggle", event => {
      const disclosure = event.target;
      if (disclosure === pins || disclosure === inference) {
        if (state && disclosure === pins) state.pinsOpen = pins.open;
        mountLists();
        return;
      }
      if (!disclosure.matches?.("[data-connection-bit-details]") || !panel.contains(disclosure)) return;
      const index = remember(disclosure);
      const list = disclosure.querySelector("[data-inspection-list]");
      if (!list || !connectionAt(index)?.bitDetails) return;
      if (!disclosure.open) list.innerHTML = "";
      else if (!list.hasChildNodes()) {
        const group = "connection-bits:" + index;
        attempt(group, () => render(list, group, tab, pages, expanded));
      }
    }, true);
  }
}
