import { escapeAttr, escapeHtml, renderDefinitionRows } from "./html.js";
import { renderObjectAttributesSection } from "./attributesPanel.js";

export const INSPECTION_ROW_PAGE_SIZE = 100;
export const INSPECTION_TARGET_PAGE_SIZE = 20;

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
  const { rows: connections, summary, displaySegment, expressionDrivers } = readPresentation(inspection);
  const pinSignals = renderPinSignals(inspection.pinSignals, options.pages);
  const signalDetails = inspection.signal ? `<section class="connection-section" data-inspector-signals>
    <h3>Signal</h3><dl class="stats-list">${renderDefinitionRows([
      ["Name", inspection.signal.name], ["Width", bitCount(inspection.signal.width)]
    ])}</dl></section>` : pinSignals;
  const traversalSection = renderAnalysisSection(inspection.traversal, options.pages);
  const connectionContent = options.connectionContent ?? `${options.connectionTools || ""}
    ${renderConnections(connections, options.pages, undefined, { displaySegment })}
    ${renderConnections(expressionDrivers, options.pages, undefined, { expressions: true, offset: connections.length })}
    ${displaySegment && inspection.busMapping
      ? `<details class="connection-adapter-details"><summary>Pin mapping</summary>${renderBusMapping(inspection.busMapping, options.pages)}</details>`
      : renderBusMapping(inspection.busMapping, options.pages)}
    ${renderHierarchyConnections(inspection.hierarchyConnections, options.pages)}
    ${connections?.length || inspection.busMapping?.rows.length ? "" : '<p class="details-empty">No connections available in this view.</p>'}`;
  return `<header class="inspector-object-header" data-inspector-summary data-inspection-origin="${escapeAttr(options.origin || "")}" data-selection-identity="${escapeAttr(options.identity || `${inspection.kind}:${canonicalName}`)}">
    ${options.scope ? `<div class="inspector-object-scope">${escapeHtml(options.scope)}</div>` : ""}
    <div class="inspector-object-name"><strong data-selection-label title="${escapeAttr(label)}">${escapeHtml(label)}</strong>
      <button class="mini-button inspector-copy-button" type="button" data-inspector-copy="${escapeAttr(canonicalName)}" title="Copy canonical name" aria-label="Copy canonical name">Copy</button></div>
    ${canonicalName !== label ? `<details class="inspector-canonical-name"><summary>Canonical name</summary><code>${escapeHtml(canonicalName)}</code></details>` : ""}
    <dl class="stats-list inspector-object-summary">${renderDefinitionRows(summary)}</dl>
    <span class="inspector-copy-status" data-inspector-copy-status role="status"></span>
  </header><section data-inspector-section="connections" data-object-connections aria-label="Connections">
    ${pinSignals}${connectionContent}</section>${renderObjectAttributesSection(inspection, signalDetails)}${traversalSection}`;
}

// Standalone callers can supply raw inspection rows without a document.
function readPresentation(inspection) {
  if (inspection.presentation) return inspection.presentation;
  const rows = inspection.connectionSummaries ?? inspection.connections ?? [];
  // Raw net summaries include unbounded names. Only the domain projection
  // knows which of these rows are physical ends or real drivers.
  const summary = inspection.kind === "net" && rows.length
    ? [["Connections", rows.length], ...(inspection.signal ? [["Width", bitCount(inspection.signal.width)]] : [])]
    : inspection.summary.filter(([key]) => !["Label", "Name"].includes(key))
      .map(([key, value]) => [key, key === "Width" && inspection.signal ? bitCount(inspection.signal.width) : value]);
  return { rows, summary };
}

function bitCount(width) {
  return Number.isSafeInteger(width) && width > 0 ? `${width} ${width === 1 ? "bit" : "bits"}` : "Unknown";
}

function renderPinSignals(signals, pages = {}) {
  if (!signals?.length) return "";
  const { page, items } = getPage(signals, "pin-signals", pages, INSPECTION_ROW_PAGE_SIZE);
  const rows = items.map(({ pin, direction, width, name }) => `<tr>
    <th scope="row"><code>${escapeHtml(pin)}</code> <span class="connection-scope-label">${escapeHtml(direction)}</span></th>
    <td>${bitCount(width)}</td><td><code>${escapeHtml(name || "—")}</code></td></tr>`).join("");
  return `<section class="connection-section" data-inspector-signals>
    <h3>Pin signals</h3>
    <div data-inspection-list="pin-signals">
      <table class="connection-table" aria-label="Pin signals">
        <thead><tr><th>Pin</th><th>Width</th><th>Signal</th></tr></thead><tbody>${rows}</tbody>
      </table>${renderPager(signals.length, "pin-signals", page, INSPECTION_ROW_PAGE_SIZE)}
    </div></section>`;
}

function renderTraversal(traversal, pages = {}) {
  if (!traversal?.length) {
    return "";
  }
  const rows = traversal.map((item, index) => `<tr>
    <th>${escapeHtml(item.label)}</th>
    <td><div data-inspection-list="traversal:${index}">${renderTargets(item.immediateTargets, item.immediate.join(", ") || "-", `traversal:${index}`, pages)}</div></td>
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

function renderConnections(connections, pages = {}, expanded = new Set(), { expressions, displaySegment, offset = 0 } = {}) {
  if (!connections?.length) {
    return "";
  }
  const group = expressions ? "expression-drivers" : "connections";
  const title = expressions ? "Expression drivers" : displaySegment ? "Display segment" : "Current module";
  const { page, start, items } = getPage(connections, group, pages, INSPECTION_ROW_PAGE_SIZE);
  const rows = items.map((connection, index) => {
    const rowIndex = offset + start + index;
    const peers = `peers:${rowIndex}`;
    const summary = connection.bitDetails?.length;
    return `<tr${summary ? ` data-connection-summary="${rowIndex}"` : ""}>
      ${expressions ? "" : displaySegment ? `<td>${escapeHtml(connection.directionLabel)}</td>` : `<td><code>${escapeHtml(connection.pin)}</code></td>
      <td>${escapeHtml(connection.directionLabel || connection.direction)}</td>`}
      <td>${connection.netTargets?.length > 1
        ? `<div data-inspection-list="nets:${rowIndex}">${renderTargets(connection.netTargets, connection.net, `nets:${rowIndex}`, pages)}</div>`
        : renderTarget(connection.netTarget, connection.net)}</td>
      <td><div data-inspection-list="${peers}">${renderTargets(connection.peerTargets, connection.peers, peers, pages)}</div>
        ${summary ? renderConnectionDisclosure(connection, rowIndex, pages, expanded.has(rowIndex)) : ""}</td>
    </tr>`;
  }).join("");

  return `<section class="connection-section"${expressions ? " data-expression-drivers" : ""}>
    <h3>${expressions ? title : `Connections <span class="connection-scope-label">${title}</span>`}</h3>
    <div data-inspection-list="${group}"><div class="connection-table-wrap" tabindex="0" role="region" aria-label="${title} connections table">
      <table class="connection-table">
        <thead><tr>${expressions ? "" : displaySegment ? "<th>Role</th>" : "<th>Pin</th><th>Dir</th>"}<th>Net</th><th>Connected</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>${renderPager(connections.length, group, page, INSPECTION_ROW_PAGE_SIZE)}</div>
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
    <td>${renderTarget(connection.target, connection.reason)}</td>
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
  const terminal = target.terminalId ? ` data-selection-target-terminal="${escapeAttr(target.terminalId)}"` : "";
  const range = target.signalRange ? ` data-selection-target-signal-range="${escapeAttr(JSON.stringify(target.signalRange))}"` : "";
  const description = target.portKind ? `${target.portKind} port ${label}` : label;
  return `<button class="selection-link" type="button" data-selection-target-kind="${escapeAttr(target.kind)}" ${valueAttribute}${hierarchyAttributes}${terminal}${range} title="Locate ${escapeAttr(description)}"><code>${escapeHtml(label)}</code></button>`;
}

function getPage(items, group, pages, size) {
  const page = Math.min(Math.max(0, pages[group] || 0), Math.max(0, Math.ceil(items.length / size) - 1));
  const start = page * size;
  return { page, start, items: items.slice(start, start + size) };
}

function renderPager(total, group, page, size) {
  if (total <= size) return "";
  const start = page * size;
  return `<div class="inspection-pagination" aria-label="Connection list pages" data-page-count="${Math.ceil(total / size)}" data-current-page="${page + 1}">
    <span>${start + 1}–${Math.min(start + size, total)} of ${total}</span>
    <button class="mini-button" type="button" data-inspection-page-group="${escapeAttr(group)}" data-inspection-page="${page - 1}"${page === 0 ? " disabled" : ""}>Previous</button>
    <button class="mini-button" type="button" data-inspection-page-group="${escapeAttr(group)}" data-inspection-page="${page + 1}"${start + size >= total ? " disabled" : ""}>Next</button>
  </div>`;
}

const listCommands = new WeakMap();
export function openInspectionPage(list, page) {
  const panel = list.closest("[data-object-connections], [data-object-analysis], [data-object-attributes]");
  const command = listCommands.get(panel);
  if (!command) throw Object.assign(new Error("Inspector list is unavailable"), {code:"UNAVAILABLE"});
  command(list.dataset.inspectionList, page - 1);
}
export function bindObjectDetailsPanel(container, inspection) {
  const panels = [
    container.querySelector?.("[data-object-connections]"),
    inspection.pinSignals?.length && container.querySelector?.("[data-object-attributes]"),
    container.querySelector?.("[data-object-analysis]")
  ].filter((panel) => panel?.querySelector && panel?.addEventListener);
  if (panels.length === 0) return;
  const pages = {};
  const { rows: connections, expressionDrivers, displaySegment } = readPresentation(inspection);
  const connectionAt = index => index < connections.length ? connections[index] : expressionDrivers?.[index - connections.length];
  const expanded = new Set();
  function rememberDisclosure(disclosure) {
    const index = Number(disclosure.dataset.connectionBitDetails);
    if (disclosure.open) expanded.add(index);
    else expanded.delete(index);
    return index;
  }
  for (const panel of panels) {
    function changePage(group, page) {
      if (!Number.isInteger(page) || page < 0) return;
      pages[group] = page;
      const list = [...panel.querySelectorAll("[data-inspection-list]")].find((item) => item.dataset.inspectionList === group);
      if (!list) return;
      // Pagination owns these read-only lists; routing and edit controls retain their bindings.
      if (group === "pin-signals") {
        list.parentElement.outerHTML = renderPinSignals(inspection.pinSignals, pages);
      } else if (group === "bus-mapping") {
        list.parentElement.outerHTML = renderBusMapping(inspection.busMapping, pages);
      } else if (group === "connections" || group === "expression-drivers") {
        for (const disclosure of list.querySelectorAll("[data-connection-bit-details]")) rememberDisclosure(disclosure);
        list.parentElement.outerHTML = group === "connections"
          ? renderConnections(connections, pages, expanded, { displaySegment })
          : renderConnections(expressionDrivers, pages, expanded, { expressions: true, offset: connections.length });
      } else if (group === "hierarchy") {
        list.parentElement.outerHTML = renderHierarchyConnections(inspection.hierarchyConnections, pages);
      } else {
        const [kind, rawIndex, bitIndex] = group.split(":");
        const index = Number(rawIndex);
        const bits = connectionAt(index)?.bitDetails;
        if (kind === "connection-bits" && bits) {
          list.innerHTML = renderConnectionBitDetails(bits, index, pages);
        } else if (kind === "traversal") {
          const item = inspection.traversal?.[index];
          if (!item) return;
          list.innerHTML = renderTargets(item.immediateTargets, item.immediate.join(", ") || "-", group, pages);
        } else if (kind === "bus-nets" || kind === "nets") {
          const item = kind === "nets" ? connectionAt(index) : inspection.busMapping?.rows.find(row => row.pin === rawIndex);
          if (!item) return;
          list.innerHTML = renderTargets(item.netTargets, item.net, group, pages);
        } else {
          const item = kind === "peers" ? connectionAt(index) : kind === "bit-peers" ? bits?.[Number(bitIndex)]
            : kind === "bus-peers" ? inspection.busMapping?.rows.find(row => row.pin === rawIndex) : null;
          if (!item) return;
          list.innerHTML = renderTargets(item.peerTargets, item.peers, group, pages);
        }
      }
      const updated = [...panel.querySelectorAll("[data-inspection-list]")].find((item) => item.dataset.inspectionList === group);
      const focusTarget = [...(updated?.querySelectorAll("[data-inspection-page-group]") || [])]
        .find((item) => item.dataset.inspectionPageGroup === group && !item.disabled);
      focusTarget?.focus({ preventScroll: true });
    }
    listCommands.set(panel,changePage);
    panel.addEventListener("click", (event) => {
      const button = event.target.closest?.("[data-inspection-page-group]");
      if (button && panel.contains(button)) changePage(button.dataset.inspectionPageGroup,Number(button.dataset.inspectionPage));
    });
    panel.addEventListener("toggle", (event) => {
      const disclosure = event.target;
      if (!disclosure.matches?.("[data-connection-bit-details]") || !panel.contains(disclosure)) return;
      const index = rememberDisclosure(disclosure);
      const list = disclosure.querySelector("[data-inspection-list]");
      const bits = connectionAt(index)?.bitDetails;
      if (!list || !bits) return;
      if (!disclosure.open) list.innerHTML = "";
      else if (!list.hasChildNodes()) list.innerHTML = renderConnectionBitDetails(bits, index, pages);
    }, true);
  }
}
