// A selection owns its panel state. No history or graph work is involved in paging.
const sessions = new WeakMap(), commands = new WeakMap();

export function openInspectionPage(list, page) {
  const panel = list.closest("[data-object-connections], [data-object-analysis], [data-object-attributes]");
  const command = commands.get(panel);
  if (!command || panel.hidden || list.isConnected === false) {
    throw Object.assign(new Error("Inspector list is unavailable"), { code: "UNAVAILABLE" });
  }
  command(list.dataset.inspectionList, page - 1, true);
}

export function activateInspectionPanel(container, tab) {
  if (!tab) { sessions.delete(container); return; }
  sessions.get(container)?.activate(tab);
}

function listIn(panel, group) {
  return [...panel.querySelectorAll("[data-inspection-list]")].find(list => list.dataset.inspectionList === group);
}

function rowKey(row) {
  if (!row) return null;
  return JSON.stringify([row.key, row.direction, row.pin, row.net, row.netTarget?.name, row.requestedRange,
    row.sourceRange, row.sequenceIndex, row.terminalId, row.bitDetails?.length,
    row.peerTargets?.length, row.peerTargets?.[0], row.peerTargets?.at(-1)]);
}

function position(container, list, group, direction) {
  if (!list) return;
  const buttons = [...(list.querySelectorAll?.("[data-inspection-page-group]") || [])]
    .filter(button => button.dataset.inspectionPageGroup === group && !button.disabled);
  const control = buttons.find(button => Math.sign(Number(button.dataset.inspectionPage) -
    (Number(button.parentElement.dataset.currentPage) - 1)) === direction) || buttons[0];
  (control || list).focus?.({ preventScroll: true });
  const tabs = container.querySelector?.("[data-inspector-tabs]");
  if (!tabs?.getBoundingClientRect || !list.getBoundingClientRect) return;
  const top = tabs.getBoundingClientRect().bottom + 6;
  container.scrollTop += list.getBoundingClientRect().top - top;
  container.dispatchEvent?.(new Event("inspection-page-positioned"));
}

export function bindInspectionLists(container, { render, pins, connectionAt, onFailure }) {
  const header = container.querySelector?.("[data-inspector-summary]");
  const identity = header?.dataset?.selectionIdentity;
  const prior = sessions.get(container);
  const same = identity && prior?.identity === identity;
  const state = same ? prior.state : { tabs: new Map(), expanded: new Map(), targets: new Map() };
  const handlers = new Map(), failures = new Set();
  const status = header?.querySelector?.("[data-inspector-copy-status]");
  const message = "Could not display this list.";
  let failedList;
  const expanded = new Set();
  function targetKey(group, index) {
    const row = connectionAt(index);
    return rowKey(group.startsWith("bit-peers:") ? row?.bitDetails?.[Number(group.split(":")[2])] : row);
  }
  const session = { identity, state, activate(tab) {
    session.activeTab = tab;
    for (const [name, mount] of handlers) mount(name === tab);
  } };
  sessions.set(container, session);
  if (same) {
    for (const [index, key] of state.expanded) {
      if (rowKey(connectionAt(index)) === key) expanded.add(index);
      else state.expanded.delete(index);
    }
    for (const [group, record] of state.targets) {
      if (targetKey(group, record.index) !== record.key) {
        delete state.tabs.get("connections")[group];
        state.targets.delete(group);
      }
    }
  }

  for (const tab of ["connections", "attributes", "analysis"]) {
    if (tab === "attributes" && !pins) continue;
    const panel = container.querySelector?.("[data-object-" + tab + "]");
    if (!panel?.querySelector || !panel.addEventListener) continue;
    if (!state.tabs.has(tab)) state.tabs.set(tab, Object.create(null));
    const pages = state.tabs.get(tab);
    const host = pins && tab !== "analysis" && panel.querySelector("[data-pin-table-host]");

    // The source may have shrunk during a refresh. Persist the page that
    // was actually mounted, so a later growth cannot resurrect an old page.
    function syncPages(root) {
      if (!Object.keys(pages).length) return;
      for (const list of root.querySelectorAll("[data-inspection-list]")) {
        const group = list.dataset.inspectionList;
        if (!pages[group]) continue;
        const current = Number(list.querySelector(":scope > [data-current-page]")?.dataset.currentPage || 1) - 1;
        if (current) pages[group] = current;
        else {
          delete pages[group];
          state.targets.delete(group);
        }
      }
    }

    function attempt(group, operation, remote = false) {
      if (sessions.get(container) !== session) return;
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
      if (disclosure.open) {
        expanded.add(index);
        state.expanded.set(index, rowKey(connectionAt(index)));
      } else {
        expanded.delete(index);
        state.expanded.delete(index);
      }
      return index;
    }
    function changePage(group, page, remote = false) {
      if (!Number.isInteger(page) || page < 0) return;
      const list = listIn(panel, group);
      if (!list) return;
      attempt(group, () => {
        for (const disclosure of list.querySelectorAll?.("[data-connection-bit-details]") || []) remember(disclosure);
        const direction = Math.sign(page - (pages[group] || 0));
        render(list, group, tab, { ...pages, [group]: page }, expanded);
        if (page) pages[group] = page;
        else {
          delete pages[group];
          state.targets.delete(group);
        }
        const [kind, index] = group.split(":");
        if (page && ["peers", "nets", "bit-peers", "connection-bits"].includes(kind)) {
          state.targets.set(group, { index: Number(index), key: targetKey(group, Number(index)) });
        }
        position(container, listIn(panel, group), group, direction);
      }, remote);
    }
    commands.set(panel, changePage);
    if (host) {
      handlers.set(tab, active => {
        if (!active) {
          if (host.firstChild) host.replaceChildren();
        } else if (!host.firstChild) {
          attempt("pin-signals", () => {
            host.innerHTML = pins(tab, pages, expanded);
            if (same) syncPages(host);
          });
        }
      });
    }
    if (same && (Object.keys(pages).length || (tab === "connections" && expanded.size))) {
      // Restore only the owning top-level lists. Rendering a parent also
      // restores its bounded child pages and open disclosures.
      if (host?.firstChild) host.replaceChildren();
      for (const list of [...panel.querySelectorAll("[data-inspection-list]")]) {
        const group = list.dataset.inspectionList;
        if (group === "pin-signals" || list.closest("[data-pin-table-host]")) continue;
        if (list.parentElement.closest("[data-inspection-list]")) continue;
        if (pages[group] || group === "connections" || group === "expression-drivers" || group === "bus-mapping") {
          attempt(group, () => render(list, group, tab, pages, expanded));
        }
      }
      syncPages(panel);
    }
    panel.addEventListener("click", event => {
      const button = event.target.closest?.("[data-inspection-page-group]");
      if (button && panel.contains(button)) changePage(button.dataset.inspectionPageGroup, Number(button.dataset.inspectionPage));
      if (event.target.closest?.("[data-inspection-parent]")) position(container, panel.querySelector(".hierarchy-connection-section"));
    });
    panel.addEventListener("toggle", event => {
      const disclosure = event.target;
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
  session.activate(prior?.activeTab || "connections");
}
