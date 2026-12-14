import { bindInspectionLists } from "./inspection_lists.js";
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
  const groups = inspection.presentation?.pinGroups;
  const hasPins = Boolean(inspection.pinSignals?.length);
  const pinTable = tab => {
    if (!hasPins) return "";
    const active = !options.deferPinTable && (options.activeTab || "connections") === tab;
    return `<div data-pin-table-host>${active
      ? renderPinSignals(inspection.pinSignals, options.pages, tab === "connections" ? groups : null) : ""}</div>`;
  };
  const visibleRows = groups || connections;
  const signalDetails = inspection.signal ? `<section class="connection-section" data-inspector-signals>
    <h3>Signal</h3><dl class="stats-list">${renderDefinitionRows([
      ["Name", inspection.signal.name], ["Width", bitCount(inspection.signal.width)]
    ])}</dl></section>` : pinTable("attributes");
  const traversalSection = renderAnalysisSection(inspection.traversal, options.pages);
  const connectionContent = options.connectionContent ?? `${options.connectionTools || ""}
    ${groups ? "" : renderConnections(connections, options.pages, undefined, { displaySegment })}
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
    ${inspection.hierarchyConnections?.length && visibleRows.length > 10
      ? '<button type="button" class="mini-button inspection-parent-link" data-inspection-parent>Parent occurrence ↓</button>' : ""}
    ${pinTable("connections")}${connectionContent}</section>${renderObjectAttributesSection(inspection, signalDetails)}${traversalSection}`;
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

function renderPinSignals(signals, pages = {}, groups, expanded = new Set()) {
  if (!signals?.length) return "";
  const source = groups || signals;
  const { page, start, items } = getPage(source, "pin-signals", pages, INSPECTION_ROW_PAGE_SIZE);
  const rows = items.map((row, i) => {
    const { pin, direction, width, name } = row, index = start + i;
    const peers = `peers:${index}`, nets = `nets:${index}`;
    const showOriginal = row.netTargets?.length > 1 || row.netTarget && name && name !== row.netTarget.label;
    const signal = row.netTargets?.length > 1
      ? `<div data-inspection-list="${nets}">${renderTargets(row.netTargets, name, nets, pages)}</div>`
      : renderTarget(row.netTarget, name || "—");
    return `<tr>
      <th scope="row"><code>${escapeHtml(pin)}</code> <span class="connection-scope-label">${escapeHtml(direction || "")}</span></th>
      <td>${bitCount(width)}</td><td>${showOriginal ? `<code class="original-connection">${escapeHtml(name)}</code>` : ""}${signal}</td>${groups ? `<td>
        <div data-inspection-list="${peers}">${renderTargets(row.peerTargets, row.peers, peers, pages)}</div>
        ${row.bitDetails?.length ? renderConnectionDisclosure(row, index, pages, expanded.has(index)) : ""}
      </td>` : ""}</tr>`;
  }).join("");
  return `<section class="connection-section" data-inspector-signals>
    <h3>Pin signals${groups ? ' <span class="connection-scope-label">Current module</span>' : ""}</h3>
    <div data-inspection-list="pin-signals">
      ${renderPager(source.length, "pin-signals", page, INSPECTION_ROW_PAGE_SIZE)}
      <table class="connection-table pin-signal-table" aria-label="Pin signals">
        <thead><tr><th>Pin</th><th>Width</th><th>Signal</th>${groups ? "<th>Connected</th>" : ""}</tr></thead>
        <tbody>${rows}</tbody>
      </table>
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
    <div data-inspection-list="${group}">${renderPager(connections.length, group, page, INSPECTION_ROW_PAGE_SIZE)}<div class="connection-table-wrap" tabindex="0" role="region" aria-label="${title} connections table">
      <table class="connection-table">
        <thead><tr>${expressions ? "" : displaySegment ? "<th>Role</th>" : "<th>Pin</th><th>Dir</th>"}<th>Net</th><th>Connected</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div></div>
  </section>`;
}

function renderConnectionDisclosure(connection, index, pages, open) {
  const label = connection.name || connection.netTarget?.label || connection.net;
  return `<details class="connection-bit-mapping" data-connection-bit-details="${index}"${open ? " open" : ""}>
    <summary aria-label="Bit mapping for ${escapeAttr(label)} to ${escapeAttr(connection.pin || connection.peers)}">Bit mapping</summary>
    <div data-inspection-list="connection-bits:${index}">${open ? renderConnectionBitDetails(connection.bitDetails, index, pages) : ""}</div>
  </details>`;
}

function renderConnectionBitDetails(details, index, pages) {
  const group = `connection-bits:${index}`;
  const { page, start, items } = getPage(details, group, pages, INSPECTION_ROW_PAGE_SIZE);
  const rows = items.map((bit, offset) => {
    const peers = `bit-peers:${index}:${start + offset}`;
    return `<tr><td>${bit.terminalId ? `<code>${escapeHtml(bit.terminalId)}</code> ` : ""}${renderTarget(bit.netTarget, bit.net)}</td>
      <td><div data-inspection-list="${peers}">${renderTargets(bit.peerTargets, bit.peers, peers, pages)}</div></td></tr>`;
  }).join("");
  return `${renderPager(details.length, group, page, INSPECTION_ROW_PAGE_SIZE)}<table class="connection-table connection-bit-mapping-table">
    <thead><tr><th>Net</th><th>Connected</th></tr></thead><tbody>${rows}</tbody>
  </table>`;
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
    <div data-inspection-list="bus-mapping">${renderPager(mapping.rows.length, "bus-mapping", page, INSPECTION_ROW_PAGE_SIZE)}<div class="connection-table-wrap" tabindex="0" role="region" aria-label="${title} bit mapping">
      <table class="connection-table">
        <thead><tr><th>Pin</th><th>Bus bits</th><th>Signal</th><th>Connected</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div></div>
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
  return `<section class="connection-section hierarchy-connection-section" tabindex="-1">
    <h3>Hierarchy <span class="connection-scope-label">Parent occurrence</span></h3>
    <div class="hierarchy-connection-note">Crosses the current module boundary to its parent occurrence.</div>
    <div data-inspection-list="hierarchy">${renderPager(connections.length, "hierarchy", page, INSPECTION_ROW_PAGE_SIZE)}<div class="connection-table-wrap" tabindex="0" role="region" aria-label="Parent occurrence connections table">
      <table class="connection-table hierarchy-connection-table">
        <thead><tr><th>Scope</th><th>Boundary</th><th>Dir</th><th>Connected</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div></div>
  </section>`;
}

function renderTargets(targets, fallback = "-", group, pages = {}) {
  if (!targets?.length) return `<code>${escapeHtml(fallback || "-")}</code>`;
  const { page, items } = getPage(targets, group, pages, INSPECTION_TARGET_PAGE_SIZE);
  return renderPager(targets.length, group, page, INSPECTION_TARGET_PAGE_SIZE)
    + items.map((target) => renderTarget(target)).join(`<span class="selection-link-separator">, </span>`);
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

export { activateInspectionPanel, openInspectionPage } from "./inspection_lists.js";

export function bindObjectDetailsPanel(container, inspection, onFailure) {
  const { rows, pinGroups, displaySegment, expressionDrivers = [] } = readPresentation(inspection);
  const primary = pinGroups || rows;
  const connectionAt = index => index < primary.length ? primary[index] : expressionDrivers[index - primary.length];
  const pins = (tab, pages, expanded) => renderPinSignals(inspection.pinSignals, pages,
    tab === "connections" ? pinGroups : null, expanded);
  bindInspectionLists(container, { connectionAt, onFailure, pins: inspection.pinSignals?.length ? pins : null,
    render(list, group, tab, pages, expanded) {
      // Only replace the requested list. Route, Timing, Adjust and other
      // controls in the same section retain their handlers.
      if (group === "pin-signals") {
        list.parentElement.outerHTML = pins(tab, pages, expanded);
      } else if (group === "bus-mapping") {
        list.parentElement.outerHTML = renderBusMapping(inspection.busMapping, pages);
      } else if (group === "connections") {
        list.parentElement.outerHTML = renderConnections(rows, pages, expanded, { displaySegment });
      } else if (group === "expression-drivers") {
        list.parentElement.outerHTML = renderConnections(expressionDrivers, pages, expanded,
          { expressions: true, offset: primary.length });
      } else if (group === "hierarchy") {
        list.parentElement.outerHTML = renderHierarchyConnections(inspection.hierarchyConnections, pages);
      } else {
        const [kind, rawIndex, bitIndex] = group.split(":");
        const index = Number(rawIndex), connection = connectionAt(index);
        const bits = connection?.bitDetails;
        if (kind === "connection-bits" && bits) {
          list.innerHTML = renderConnectionBitDetails(bits, index, pages);
        } else if (kind === "traversal") {
          const item = inspection.traversal?.[index];
          if (item) list.innerHTML = renderTargets(item.immediateTargets, item.immediate.join(", ") || "-", group, pages);
        } else {
          const item = kind === "bit-peers" ? bits?.[Number(bitIndex)]
            : kind.startsWith("bus-") ? inspection.busMapping?.rows.find(row => row.pin === rawIndex) : connection;
          if (!item) return;
          const nets = kind === "nets" || kind === "bus-nets";
          list.innerHTML = nets ? renderTargets(item.netTargets, item.net, group, pages)
            : renderTargets(item.peerTargets, item.peers, group, pages);
        }
      }
    }
  });
}
