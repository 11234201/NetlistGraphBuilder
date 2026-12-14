import { escapeAttr, escapeHtml, renderDefinitionRows } from "./html.js";
import { createAttributePages, describeAttributeContent, renderAttributeBlock } from "./attributesPanel.js";
import {
  INSPECTION_ROW_PAGE_SIZE, INSPECTION_TARGET_PAGE_SIZE, bindInspectionPages, clampInspectionPage,
  focusInspectionPage, getPage, renderPager
} from "./inspection_paging.js";
export { INSPECTION_ROW_PAGE_SIZE, INSPECTION_TARGET_PAGE_SIZE, openInspectionPage } from "./inspection_paging.js";

function renderAnalysisSection(traversal, pages) {
  const content = renderTraversal(traversal, pages) ||
    '<p class="recon-selection-hint">Select a result in Navigator → Analysis to inspect its paths.</p>';
  return `<section data-inspector-section="analysis" data-object-analysis aria-label="Analysis" hidden>${content}</section>`;
}

export function renderEmptySelection() {
  return `<section data-inspector-section="connections" class="details-empty">Select a cell, net or port, or press / to search.</section>
    ${renderAnalysisSection()}`;
}

export function renderObjectDetails(inspection, options = {}) {
  if (!inspection) {
    return "";
  }
  const label = options.label || inspection.summary.find(([key]) => key === "Label" || key === "Name")?.[1] || "Selected object";
  const canonicalName = options.canonicalName || label;
  const connections = inspection.connectionSummaries ?? inspection.connections;
  const summary = (inspection.displaySummary ?? inspection.summary).filter(([key]) => !["Label", "Name"].includes(key)).map(([key, value]) => {
    if (key === "Width" && inspection.signal) return [key, bitCount(inspection.signal.width)];
    if (inspection.kind !== "net" || (key !== "Driver" && key !== "Loads")) return [key, value];
    const role = key === "Driver" ? "driver" : "load";
    const count = connections?.filter((item) => item.pin === role).length || 0;
    return [key, `${count} connection(s); see Connections`];
  });
  const pinSignals = renderPinSignals(inspection.pinSignals, options.pages, options.deferLists);
  const { blocks } = describeAttributeContent(inspection);
  const attributes = blocks.map(block => {
    if (block.kind === "pins") return pinSignals;
    if (block.kind === "signal") return `<section class="connection-section" data-inspector-signals>
      <h3>Signal</h3><dl class="stats-list">${renderDefinitionRows([
        ["Name", inspection.signal.name], ["Width", bitCount(inspection.signal.width)]
      ])}</dl></section>`;
    return renderAttributeBlock(block, options);
  }).join("");
  const traversalSection = renderAnalysisSection(inspection.traversal, options.pages);
  const connectionContent = options.connectionContent ?? `${options.connectionTools || ""}${renderBusMapping(inspection.busMapping, options.pages)}
    ${renderConnections(connections, options.pages)}${renderHierarchyConnections(inspection.hierarchyConnections, options.pages)}
    ${connections?.length || inspection.busMapping?.rows.length ? "" : '<p class="details-empty">No connections available in this view.</p>'}`;
  return `<header class="inspector-object-header" data-inspector-summary data-selection-identity="${escapeAttr(options.identity || `${inspection.kind}:${canonicalName}`)}">
    ${options.scope ? `<div class="inspector-object-scope">${escapeHtml(options.scope)}</div>` : ""}
    <div class="inspector-object-name"><strong data-selection-label title="${escapeAttr(label)}">${escapeHtml(label)}</strong>
      <button class="mini-button inspector-copy-button" type="button" data-inspector-copy="${escapeAttr(canonicalName)}" title="Copy canonical name" aria-label="Copy canonical name">Copy</button></div>
    ${canonicalName !== label ? `<details class="inspector-canonical-name"><summary>Canonical name</summary><code>${escapeHtml(canonicalName)}</code></details>` : ""}
    <dl class="stats-list inspector-object-summary">${renderDefinitionRows(summary)}</dl>
    <span class="inspector-copy-status" data-inspector-copy-status role="status"></span>
  </header><section data-inspector-section="connections" data-object-connections aria-label="Connections">
    ${pinSignals}${connectionContent}</section>${attributes ? `<section data-inspector-section="attributes" data-object-attributes aria-label="Attributes">${attributes}</section>` : ""}${traversalSection}`;
}

function bitCount(width) {
  return Number.isSafeInteger(width) && width > 0 ? `${width} ${width === 1 ? "bit" : "bits"}` : "Unknown";
}

function renderPinSignals(signals, pages = {}, defer = false) {
  if (!signals?.length) return "";
  const long = signals.length > INSPECTION_ROW_PAGE_SIZE;
  const list = `<div data-inspection-list="pin-signals"${long && defer ? " data-deferred-list" : ""}>${
    long && defer ? "" : pinTable(signals, pages)}</div>`;
  return `<section class="connection-section" data-inspector-signals>${long
    ? `<details data-inspector-pin-details open><summary>Pin signals · ${signals.length}</summary>${list}</details>`
    : `<h3>Pin signals</h3>${list}`}</section>`;
}

function pinTable(signals, pages) {
  const { page, items } = getPage(signals, "pin-signals", pages, INSPECTION_ROW_PAGE_SIZE);
  const rows = items.map(({ pin, direction, width, name }) => `<tr>
    <th scope="row"><code>${escapeHtml(pin)}</code> <span class="connection-scope-label">${escapeHtml(direction)}</span></th>
    <td>${bitCount(width)}</td><td><code>${escapeHtml(name || "—")}</code></td></tr>`).join("");
  return `<table class="connection-table" aria-label="Pin signals">
    <thead><tr><th>Pin</th><th>Width</th><th>Signal</th></tr></thead><tbody>${rows}</tbody>
    </table>${renderPager(signals.length, "pin-signals", page, INSPECTION_ROW_PAGE_SIZE)}`;
}

function renderTraversal(traversal, pages = {}) {
  if (!traversal?.length) {
    return "";
  }
  const rows = traversal.map((item, index) => `<tr>
    <th>${escapeHtml(item.label)}</th>
    <td><div data-inspection-list="traversal:${index}">${renderTraversalTargets(item, `traversal:${index}`, pages)}</div></td>
    <td>${escapeHtml(item.transitiveCount)}</td>
    <td>${escapeHtml(item.maxDepth)}</td>
  </tr>`).join("");
  return `<section class="connection-section">
    <h3>Traversal</h3>
    <div class="connection-table-wrap" tabindex="0" role="region" aria-label="Traversal table">
      <table class="connection-table traversal-table">
        <thead><tr><th>Dir</th><th>Immediate</th><th>Nodes</th><th>Depth</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  </section>`;
}

function renderTraversalTargets(item, group, pages) {
  const fallback = item.immediateTargets?.length ? "" : item.immediate.join(", ") || "-";
  return renderTargets(item.immediateTargets, fallback, group, pages);
}

function renderConnections(connections, pages = {}, expanded = new Set()) {
  if (!connections?.length) {
    return "";
  }
  const { page, start, items } = getPage(connections, "connections", pages, INSPECTION_ROW_PAGE_SIZE);
  const rows = items.map((connection, index) => {
    const rowIndex = start + index;
    const peers = `peers:${rowIndex}`;
    const summary = connection.bitDetails?.length;
    return `<tr${summary ? ` data-connection-summary="${rowIndex}"` : ""}>
      <td><code>${escapeHtml(connection.pin)}</code></td>
      <td>${escapeHtml(connection.direction)}</td>
      <td>${renderTarget(connection.netTarget, connection.net)}</td>
      <td><div data-inspection-list="${peers}">${renderTargets(connection.peerTargets, connection.peers, peers, pages)}</div>
        ${summary ? renderConnectionDisclosure(connection, rowIndex, pages, expanded.has(rowIndex)) : ""}</td>
    </tr>`;
  }).join("");

  return `<section class="connection-section">
    <h3>Connections <span class="connection-scope-label">Current module</span></h3>
    <div data-inspection-list="connections"><div class="connection-table-wrap" tabindex="0" role="region" aria-label="Current module connections table">
      <table class="connection-table">
        <thead><tr><th>Pin</th><th>Dir</th><th>Net</th><th>Connected</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>${renderPager(connections.length, "connections", page, INSPECTION_ROW_PAGE_SIZE)}</div>
  </section>`;
}

function renderConnectionDisclosure(connection, index, pages, open) {
  const label = connection.netTarget?.label || connection.net;
  return `<details class="connection-bit-mapping" data-connection-bit-details="${index}"${open ? " open" : ""}>
    <summary aria-label="Bit mapping for ${escapeAttr(label)} to ${escapeAttr(connection.peers)}">Bit mapping</summary>
    <div data-inspection-list="connection-bits:${index}">${open ? renderConnectionBitDetails(connection.bitDetails, index, pages) : ""}</div>
  </details>`;
}

function renderConnectionBitDetails(details, index, pages) {
  const group = `connection-bits:${index}`;
  const { page, start, items } = getPage(details, group, pages, INSPECTION_ROW_PAGE_SIZE);
  const rows = items.map((bit, offset) => {
    const peers = `bit-peers:${index}:${start + offset}`;
    return `<tr><td>${renderTarget(bit.netTarget, bit.net)}</td>
      <td><div data-inspection-list="${peers}">${renderTargets(bit.peerTargets, bit.peers, peers, pages)}</div></td></tr>`;
  }).join("");
  return `<table class="connection-table connection-bit-mapping-table">
    <thead><tr><th>Net</th><th>Connected</th></tr></thead><tbody>${rows}</tbody>
  </table>${renderPager(details.length, group, page, INSPECTION_ROW_PAGE_SIZE)}`;
}

const busConnectionStatus = new Map([
  ["outside-view", "Outside view"], ["unused", "Unused"], ["unrouted", "Not routed"]
]);

function renderBusMapping(mapping, pages = {}) {
  if (!mapping?.rows.length) return "";
  const { page, items } = getPage(mapping.rows, "bus-mapping", pages, INSPECTION_ROW_PAGE_SIZE);
  const title = mapping.kind === "split" ? "Bus Split" : "Bus Join";
  const rows = items.map(row => `<tr${row.pin == null ? "" : ` data-bus-mapping-pin="${escapeAttr(row.pin)}"`}>
    <th scope="row"><code>${escapeHtml(row.pin ?? "—")}</code><br>${escapeHtml(row.direction)}</th>
    <td><code>${escapeHtml(row.bits || "—")}</code></td>
    <td>${row.netTargets?.length > 1
      ? `<div data-inspection-list="bus-nets:${escapeAttr(row.pin)}">${renderTargets(row.netTargets, row.net, `bus-nets:${row.pin}`, pages)}</div>`
      : renderTarget(row.netTarget, row.net)}</td>
    <td>${row.peerTargets?.length > 1
      ? `<div data-inspection-list="bus-peers:${escapeAttr(row.pin)}">${renderTargets(row.peerTargets, "-", `bus-peers:${row.pin}`, pages)}</div>`
      : renderTarget(row.peerTarget, busConnectionStatus.get(row.status) ?? "-")}</td>
  </tr>`).join("");
  return `<section class="connection-section" data-bus-mapping="${escapeAttr(mapping.kind)}">
    <h3>${title} <span class="connection-scope-label">Bit mapping</span></h3>
    <div data-inspection-list="bus-mapping"><div class="connection-table-wrap" tabindex="0" role="region" aria-label="${title} bit mapping">
      <table class="connection-table">
        <thead><tr><th>Pin</th><th>Bus bits</th><th>Signal</th><th>Connected</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>${renderPager(mapping.rows.length, "bus-mapping", page, INSPECTION_ROW_PAGE_SIZE)}</div>
  </section>`;
}

function renderHierarchyConnections(connections, pages = {}) {
  if (!connections?.length) return "";
  const { page, items } = getPage(connections, "hierarchy", pages, INSPECTION_ROW_PAGE_SIZE);
  const rows = items.map((connection) => `<tr>
    <td><span class="hierarchy-scope-badge">${escapeHtml(connection.scope)}</span></td>
    <td><code>${escapeHtml(connection.boundary)}</code></td>
    <td>${escapeHtml(connection.portDirection)} · ${escapeHtml(connection.flow)}</td>
    <td>${renderTarget(connection.target)}</td>
  </tr>`).join("");
  return `<section class="connection-section hierarchy-connection-section">
    <h3>Hierarchy <span class="connection-scope-label">Parent occurrence</span></h3>
    <div class="hierarchy-connection-note">Crosses the current module boundary to its parent occurrence.</div>
    <div data-inspection-list="hierarchy"><div class="connection-table-wrap" tabindex="0" role="region" aria-label="Parent occurrence connections table">
      <table class="connection-table hierarchy-connection-table">
        <thead><tr><th>Scope</th><th>Boundary</th><th>Dir</th><th>Connected</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>${renderPager(connections.length, "hierarchy", page, INSPECTION_ROW_PAGE_SIZE)}</div>
  </section>`;
}

function renderTargets(targets, fallback = "-", group, pages = {}) {
  if (!targets?.length) return `<code>${escapeHtml(fallback || "-")}</code>`;
  const { page, items } = getPage(targets, group, pages, INSPECTION_TARGET_PAGE_SIZE);
  return items.map((target) => renderTarget(target)).join(`<span class="selection-link-separator">, </span>`)
    + renderPager(targets.length, group, page, INSPECTION_TARGET_PAGE_SIZE);
}

function renderTarget(target, fallback = "-") {
  if (!target) return `<code>${escapeHtml(fallback || "-")}</code>`;
  const valueAttribute = target.kind === "net"
    ? `data-selection-target-name="${escapeAttr(target.name)}"`
    : `data-selection-target-id="${escapeAttr(target.id)}"`;
  const name = target.label || target.name || target.id || fallback;
  const label = target.terminalLabel ? `${target.terminalLabel} · ${name}` : name;
  const hierarchyAttributes = target.moduleName
    ? ` data-selection-target-module="${escapeAttr(target.moduleName)}" data-selection-target-root-module="${escapeAttr(target.rootModuleName || target.moduleName)}" data-selection-target-occurrence="${escapeAttr(JSON.stringify(target.occurrencePath || []))}"`
    : "";
  return `<button class="selection-link" type="button" data-selection-target-kind="${escapeAttr(target.kind)}" ${valueAttribute}${hierarchyAttributes} title="Locate ${escapeAttr(label)}"><code>${escapeHtml(label)}</code></button>`;
}

function listFor(panel, group) {
  return [...panel.querySelectorAll("[data-inspection-list]")].find(item => item.dataset.inspectionList === group);
}

export function bindObjectDetailsPanel(container, inspection) {
  const connections = inspection.connectionSummaries ?? inspection.connections;
  const { blocks } = describeAttributeContent(inspection);
  const definition = blocks.find(block => block.kind === "definition")?.definition;
  for (const section of ["connections", "attributes", "analysis"]) {
    const panel = container.querySelector?.(`[data-object-${section}]`);
    if (!panel?.querySelector || !panel.addEventListener) continue;
    const pins = panel.querySelector("[data-inspector-pin-details]");
    const inference = panel.querySelector("[data-inspector-inference-details]");
    const annotations = new Map();
    let state = {}, pages = {}, expanded = new Set(), owners = new Map(), active = false;
    function connectionKey(index) {
      const row = connections?.[index];
      return row && JSON.stringify([row.pin, row.direction, row.netTarget?.name, row.netTarget?.occurrencePath,
        row.peerTargets?.[0]?.id, row.netTarget?.signalSpan]);
    }
    function rememberDisclosure(disclosure) {
      const index = Number(disclosure.dataset.connectionBitDetails);
      owners.set(index, connectionKey(index));
      if (disclosure.open) expanded.add(index);
      else expanded.delete(index);
      return index;
    }

    function content(group) {
      if (group === "pin-signals") return pinTable(inspection.pinSignals, pages);
      if (!group) return renderDefinitionRows(definition?.details ?? []);
      if (!annotations.has(group)) {
        const block = blocks.find(item => item.kind === "annotations" && "attributes:" + item.source === group);
        annotations.set(group, createAttributePages(block));
      }
      return annotations.get(group)(pages);
    }

    function mountLists() {
      for (const list of panel.querySelectorAll("[data-deferred-list]")) {
        const disclosure = list.closest("details");
        if (active && (!disclosure || disclosure.open)) {
          if (!list.hasChildNodes()) list.innerHTML = content(list.dataset.inspectionList);
        } else if (list.hasChildNodes()) list.replaceChildren();
      }
    }

    function restorePages() {
      // Discard a row's old page and disclosure when its target changes.
      // A filtered view can reorder rows while keeping the same selection.
      const changed = new Set();
      for (const [index, owner] of owners) {
        if (connectionKey(index) === owner) continue;
        changed.add(index);
        expanded.delete(index);
        owners.delete(index);
      }
      const totals = {
        connections: connections?.length, hierarchy: inspection.hierarchyConnections?.length,
        "pin-signals": inspection.pinSignals?.length, "bus-mapping": inspection.busMapping?.rows?.length,
        "attributes:object": inspection.attributes?.length, "attributes:module": inspection.moduleAttributes?.length
      };
      const restore = new Set();
      for (const group of Object.keys(pages)) {
        const [kind, index] = group.split(":");
        if (Object.hasOwn(totals, group)) pages[group] = clampInspectionPage(totals[group] || 0, pages[group]);
        if (["peers", "connection-bits", "bit-peers"].includes(kind)) {
          if (changed.has(Number(index))) delete pages[group];
          else restore.add("connections");
        } else if (kind === "bus-nets" || kind === "bus-peers") restore.add("bus-mapping");
        else if (pages[group] && kind !== "pin-signals" && kind !== "attributes") restore.add(group);
      }
      if (expanded.size) restore.add("connections");
      for (const group of restore) changePage(group, pages[group] || 0, false);
    }

    function activate(next, visible) {
      if (state !== next) {
        state = next;
        pages = state.pages ??= {};
        expanded = state.expanded ??= new Set();
        owners = state.owners ??= new Map();
        if (pins) pins.open = state.pinsOpen ?? true;
        restorePages();
      }
      active = visible;
      mountLists();
    }

    function changePage(group, page, focus = true) {
      if (!Number.isInteger(page) || page < 0) return;
      const list = listFor(panel, group);
      if (!list) return;
      pages[group] = page;
      // Only replace the target list. Routing and editing retain their bindings.
      if (group === "pin-signals" || group.startsWith("attributes:")) {
        list.innerHTML = content(group);
      } else if (group === "bus-mapping") {
        list.parentElement.outerHTML = renderBusMapping(inspection.busMapping, pages);
      } else if (group === "connections") {
        if (focus) for (const disclosure of list.querySelectorAll("[data-connection-bit-details]")) rememberDisclosure(disclosure);
        list.parentElement.outerHTML = renderConnections(connections, pages, expanded);
      } else if (group === "hierarchy") {
        list.parentElement.outerHTML = renderHierarchyConnections(inspection.hierarchyConnections, pages);
      } else {
        const [kind, rawIndex, bitIndex] = group.split(":");
        const index = Number(rawIndex);
        if (["peers", "connection-bits", "bit-peers"].includes(kind)) owners.set(index, connectionKey(index));
        const bits = connections?.[index]?.bitDetails;
        if (kind === "connection-bits" && bits) {
          list.innerHTML = renderConnectionBitDetails(bits, index, pages);
        } else if (kind === "traversal") {
          const item = inspection.traversal?.[index];
          if (!item) return;
          list.innerHTML = renderTraversalTargets(item, group, pages);
        } else if (kind === "bus-nets") {
          const item = inspection.busMapping?.rows.find(row => row.pin === rawIndex);
          if (!item) return;
          list.innerHTML = renderTargets(item.netTargets, item.net, group, pages);
        } else {
          const item = kind === "peers" ? connections?.[index] : kind === "bit-peers" ? bits?.[Number(bitIndex)]
            : kind === "bus-peers" ? inspection.busMapping?.rows.find(row => row.pin === rawIndex) : null;
          if (!item) return;
          list.innerHTML = renderTargets(item.peerTargets, item.peers, group, pages);
        }
      }
      const updated = listFor(panel, group);
      const current = updated?.querySelector?.(":scope > [data-current-page]");
      if (current) pages[group] = Number(current.dataset.currentPage) - 1;
      if (focus) focusInspectionPage(panel, updated);
    }
    bindInspectionPages(panel, changePage, activate);
    panel.addEventListener("toggle", (event) => {
      const disclosure = event.target;
      if (disclosure === pins || disclosure === inference) {
        if (disclosure === pins) state.pinsOpen = pins.open;
        mountLists();
        return;
      }
      if (!disclosure.matches?.("[data-connection-bit-details]") || !panel.contains(disclosure)) return;
      const index = rememberDisclosure(disclosure);
      const list = disclosure.querySelector("[data-inspection-list]");
      const bits = connections?.[index]?.bitDetails;
      if (!list || !bits) return;
      if (!disclosure.open) list.innerHTML = "";
      else if (!list.hasChildNodes()) list.innerHTML = renderConnectionBitDetails(bits, index, pages);
    }, true);
  }
}
