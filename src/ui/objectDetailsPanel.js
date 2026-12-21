import { bindInspectionWindows } from "./inspection_windows.js";
import { bindInspectionLists } from "./inspection_lists.js";
import { escapeAttr, escapeHtml, renderDefinitionRows } from "./html.js";
import { describeAttributeContent, renderAttributeBlock } from "./attributesPanel.js";
import { getPage, INSPECTION_ROW_PAGE_SIZE, INSPECTION_TARGET_PAGE_SIZE } from "./inspection_paging.js";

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

// Mount the active pin table once, after its tab and saved page are known.
export function mountObjectDetails(container, inspection, options = {}, footer = "") {
  const { onOpenInModule, onListFailure } = options;
  const { blocks } = describeAttributeContent(inspection);
  const tables = container.ownerDocument && new Map();
  container.className = "details-block";
  container.innerHTML = renderObjectDetails(inspection, { ...options, blocks, tables, deferLists: true }) + footer +
    (onOpenInModule ? '<button type="button" class="mini-button" data-inspector-action="open-in-module">Open in module</button>' : "");
  if (tables) bindInspectionWindows(container, tables, onListFailure, {
    targets: renderTarget, bits: renderBitRow
  });
  else bindObjectDetailsPanel(container, inspection, onListFailure, blocks);
  if (onOpenInModule) container.querySelector('[data-inspector-action="open-in-module"]')?.addEventListener("click", onOpenInModule);
}

export function renderObjectDetails(inspection, options = {}) {
  if (!inspection) {
    return "";
  }
  const bus = inspection.busIdentity;
  const label = (inspection.kind === "net" && bus?.title) || options.label ||
    inspection.summary.find(([key]) => key === "Label" || key === "Name")?.[1] || "Selected object";
  const canonicalName = options.canonicalName || label;
  const copy = bus ? bus.copyName : inspection.signalCopyName || canonicalName;
  const copyAction = !copy ? "No unique signal to copy" : bus?.copyExpression ? "Copy expression" :
    bus && inspection.kind === "wiring" ? "Copy common signal" :
      bus || inspection.signalCopyName ? "Copy signal" : "Copy canonical name";
  const { rows: connections, summary, displaySegment, expressionDrivers, pinGroups: groups } = readPresentation(inspection);
  const { activeTab = "connections" } = options;
  // A DOM mount collects row renderers. Callers requesting a static snapshot
  // still receive a bounded slice of the identical rows without a document.
  const source = tab => options.tables ? { tables: options.tables, tab } : options.pages;
  const pages = source("connections");
  const pinTable = tab => {
    if (!inspection.pinSignals?.length) return "";
    const active = !options.deferLists && activeTab === tab;
    const pinGroups = tab === "connections" ? groups : null;
    const title = "Pin signals" + (pinGroups ? ' <span class="connection-scope-label">Current module</span>' : "");
    const list = `<div data-deferred-list data-pin-list${active ? ' data-inspection-list="pin-signals"' : ""}>${
      active || options.tables ? renderPinSignals(inspection.pinSignals, source(tab), pinGroups) : ""}</div>`;
    return `<section class="connection-section" data-pin-table-host${active ? " data-inspector-signals" : ""}>${
      inspection.pinSignals.length > INSPECTION_ROW_PAGE_SIZE
        ? `<details data-inspector-pin-details open><summary>${title} · ${inspection.pinSignals.length}</summary>${list}</details>`
        : `<h3>${title}</h3>${list}`}</section>`;
  };
  const visibleRows = groups || connections;
  const blocks = options.blocks ?? describeAttributeContent(inspection).blocks;
  const attributes = blocks.map(block => {
    if (block.kind === "pins") return pinTable("attributes");
    if (block.kind === "signal") return `<section class="connection-section" data-inspector-signals>
      <h3>Signal</h3><dl class="stats-list">${renderDefinitionRows([
        ["Name", inspection.signal.name],
        ...(inspection.coverageRows && inspection.kind === "port" ? [] : [["Width", bitCount(inspection.signal.width)]]),
        ...(inspection.coverageRows || [])
      ])}</dl></section>`;
    return renderAttributeBlock(block, { ...options, pages: source("attributes") });
  }).join("");
  const traversalSection = renderAnalysisSection(inspection.traversal, source("analysis"));
  const connectionContent = options.connectionContent ?? `${options.connectionTools || ""}
    ${groups ? "" : renderConnections(connections, pages, undefined, { displaySegment })}
    ${renderConnections(expressionDrivers, pages, undefined, { expressions: true, offset: visibleRows.length })}
    ${renderSignalSources(bus?.segments, pages)}
    ${displaySegment && inspection.busMapping
      ? `<details class="connection-adapter-details"><summary>Pin mapping</summary>${renderBusMapping(inspection.busMapping, pages)}</details>`
      : renderBusMapping(inspection.busMapping, pages)}
    ${renderHierarchyConnections(inspection.hierarchyConnections, pages)}
    ${connections?.length || inspection.busMapping?.rows.length ? "" : '<p class="details-empty">No connections available in this view.</p>'}`;
  return `<header class="inspector-object-header" data-inspector-summary data-inspection-origin="${escapeAttr(options.origin || "")}" data-selection-identity="${escapeAttr(options.identity || `${inspection.kind}:${canonicalName}`)}">
    ${options.scope ? `<div class="inspector-object-scope">${escapeHtml(options.scope)}</div>` : ""}
    <div class="inspector-object-name"><strong data-selection-label title="${escapeAttr(label)}">${escapeHtml(label)}</strong>
      <button class="mini-button inspector-copy-button" type="button" data-inspector-copy="${escapeAttr(copy || "")}" title="${copyAction}" aria-label="${copyAction}"${bus ? ' data-bus-copy="' + (bus.copyExpression ? "expression" : "signal") + '"' : ""}${copy ? "" : " disabled"}>Copy</button></div>
    ${!bus && canonicalName !== label ? `<details class="inspector-canonical-name"><summary>Canonical name</summary><code>${escapeHtml(canonicalName)}</code></details>` : ""}
    <dl class="stats-list inspector-object-summary">${renderDefinitionRows(summary)}</dl>
    <span class="inspector-copy-status" data-inspector-copy-status role="status"></span>
  </header><section data-inspector-section="connections" data-object-connections aria-label="Connections">
    ${inspection.hierarchyConnections?.length && visibleRows.length > 10
      ? '<button type="button" class="mini-button inspection-parent-link" data-inspection-parent>Parent occurrence ↓</button>' : ""}
    ${pinTable("connections")}${connectionContent}</section>${attributes ? `<section data-inspector-section="attributes" data-object-attributes aria-label="Attributes">${attributes}</section>` : ""}${traversalSection}`;
}

// Standalone callers can supply raw inspection rows without a document.
function readPresentation(inspection) {
  if (inspection.presentation) return inspection.presentation;
  const rows = inspection.connectionSummaries ?? inspection.connections ?? [];
  // Raw net summaries include unbounded names. Only the domain projection
  // knows which of these rows are physical ends or real drivers.
  const summary = inspection.kind === "net" && rows.length
    ? [["Connections", rows.length], ...(inspection.signal ? [["Width", bitCount(inspection.signal.width)]] : [])]
    : (inspection.displaySummary ?? inspection.summary).filter(([key]) => !["Label", "Name"].includes(key))
      .map(([key, value]) => [key, key === "Width" && inspection.signal ? bitCount(inspection.signal.width) : value]);
  return { rows, summary };
}

function bitCount(width) {
  return Number.isSafeInteger(width) && width > 0 ? `${width} ${width === 1 ? "bit" : "bits"}` : "Unknown";
}

function inspectionTable(pages, table, rowHtml) {
  const { rows, ref, label, columns, style = "", wrap, offset = 0 } = table;
  const header = "<thead><tr>" + columns.map(column => "<th>" + escapeHtml(column) + "</th>").join("") + "</tr></thead>";
  const className = ("connection-table " + style).trim();
  if (pages?.tables) {
    pages.tables.set(pages.tab + "/" + ref, { ...table, header, className,
      renderRow: (index, context) => rowHtml(rows[index], index + offset, context) });
    return "";
  }
  const { pager, start, items } = getPage(rows, ref, pages || {});
  const body = items.map((item, index) => rowHtml(item, start + index + offset, pages)).join("");
  if (wrap) return pager + renderScrollableTable(label, columns, body, style);
  const title = ref === "pin-signals" ? ' aria-label="Pin signals"' : "";
  return pager + `<table class="${className}"${title}>${header}<tbody>${body}</tbody></table>`;
}

function renderPinSignals(signals, pages = {}, groups, expanded = new Set()) {
  if (!signals?.length) return "";
  return inspectionTable(pages, { ref: "pin-signals", rows: groups || signals, label: "Pin signals",
    style: "pin-signal-table", columns: ["Pin", "Width", "Signal", ...(groups ? ["Connected"] : [])] }, (row, index, ctx) => {
    const { pin, direction, width, name } = row;
    const showOriginal = row.netTargets?.length > 1 || row.netTarget && name && name !== row.netTarget.label;
    const original = showOriginal ? `<code class="original-connection">${escapeHtml(name)}</code>` : "";
    return `<tr>
      <th scope="row"><code>${escapeHtml(pin)}</code> <span class="connection-scope-label">${escapeHtml(direction || "")}</span></th>
      <td>${bitCount(width)}</td><td>${original}${renderNet(row, "nets:" + index, ctx, name || "—")}</td>
      ${groups ? renderConnected(row, index, ctx, expanded) : ""}</tr>`;
  });
}

function renderScrollableTable(label, columns, rows, style = "") {
  const headers = columns.map(column => `<th>${escapeHtml(column)}</th>`).join("");
  return `<div class="connection-table-wrap" tabindex="0" role="region" aria-label="${escapeAttr(label)}">
    <table class="connection-table${style ? " " + style : ""}">
      <thead><tr>${headers}</tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </div>`;
}

function renderTraversal(traversal, pages = {}) {
  if (!traversal?.length) return "";
  const table = inspectionTable(pages, { ref: "traversal", rows: traversal, label: "Traversal table",
    style: "traversal-table", columns: ["Dir", "Immediate", "Nodes", "Depth"], wrap: true }, (item, index, ctx) => `<tr>
    <th>${escapeHtml(item.label)}</th>
    <td>${renderLinks(item.immediateTargets, item.immediateTargets?.length ? "" : item.immediate.join(", "), "traversal:" + index, ctx)}</td>
    <td>${escapeHtml(item.transitiveCount)}</td>
    <td>${escapeHtml(item.maxDepth)}</td>
  </tr>`);
  return `<section class="connection-section">
    <h3>Traversal</h3>
    <div data-inspection-list="traversal">${table}</div>
  </section>`;
}

function renderConnections(connections, pages = {}, expanded = new Set(), { expressions, displaySegment, offset = 0 } = {}) {
  if (!connections?.length) return "";
  const group = expressions ? "expression-drivers" : "connections";
  const columns = expressions ? [] : displaySegment ? ["Role"] : ["Pin", "Dir"];
  const title = expressions ? "Expression drivers" : displaySegment ? "Display segment" : "Current module";
  const table = inspectionTable(pages, { rows: connections, ref: group, label: title + " connections table",
    columns: [...columns, "Net", "Connected"], wrap: true, offset }, (connection, rowIndex, ctx) => {
    const summary = connection.bitDetails?.length;
    return `<tr${summary ? ` data-connection-summary="${rowIndex}"` : ""}>
      ${expressions ? "" : displaySegment ? `<td>${escapeHtml(connection.directionLabel)}</td>` : `<td><code>${escapeHtml(connection.pin)}</code></td>
      <td>${escapeHtml(connection.directionLabel || connection.direction)}</td>`}
      <td>${renderNet(connection, "nets:" + rowIndex, ctx)}</td>
      ${renderConnected(connection, rowIndex, ctx, expanded)}</tr>`;
  });
  return `<section class="connection-section"${expressions ? " data-expression-drivers" : ""}>
    <h3>${expressions ? title : `Connections <span class="connection-scope-label">${title}</span>`}</h3>
    <div data-inspection-list="${group}">${table}</div>
  </section>`;
}

function renderNet(row, group, pages, fallback = row.net) {
  return row.netTargets?.length > 1
    ? renderLinks(row.netTargets, fallback, group, pages)
    : renderTarget(row.netTarget, fallback);
}

function renderConnected(row, index, pages, expanded) {
  const links = renderLinks(row.peerTargets, row.peers, "peers:" + index, pages);
  const details = row.bitDetails?.length ? renderConnectionDisclosure(row, index, pages, expanded.has(index)) : "";
  return `<td>${links}${details}</td>`;
}

function renderConnectionDisclosure(connection, index, pages, open) {
  const label = connection.name || connection.netTarget?.label || connection.net;
  if (pages?.expanded) open = pages.expanded(index, connection);
  return `<details class="connection-bit-mapping" data-connection-bit-details="${index}"${open ? " open" : ""}>
    <summary aria-label="Bit mapping for ${escapeAttr(label)} to ${escapeAttr(connection.pin || connection.peers)}">Bit mapping${pages?.bitLabel?.(connection.bitDetails) || ""}</summary>
    <div data-inspection-list="connection-bits:${index}">${open ? renderConnectionBitDetails(connection.bitDetails, index, pages) : ""}</div>
  </details>`;
}

function renderBitRow(bit, offset, pages, index) {
  const peers = `bit-peers:${index}:${offset}`;
  return `<tr><td>${bit.terminalId ? `<code>${escapeHtml(bit.terminalId)}</code> ` : ""}${renderTarget(bit.netTarget, bit.net)}</td>
    <td>${renderLinks(bit.peerTargets, bit.peers, peers, pages)}</td></tr>`;
}

function renderConnectionBitDetails(details, index, pages) {
  const group = `connection-bits:${index}`;
  const { pager, start, items } = getPage(details, group, pages);
  const rows = items.map((bit, offset) => renderBitRow(bit, start + offset, pages, index)).join("");
  return `${pager}<table class="connection-table connection-bit-mapping-table">
    <thead><tr><th>Net</th><th>Connected</th></tr></thead><tbody>${rows}</tbody>
  </table>`;
}

const busConnectionStatus = new Map([
  ["outside-view", "Outside view"], ["unused", "Unused"], ["unrouted", "Not routed"]
]);

function renderSignalSources(segments, pages = {}) {
  if (!segments?.length) return "";
  const table = inspectionTable(pages, { ref: "signal-sources", rows: segments, label: "Signal sources",
    columns: ["Source", "Target", "Position"] }, ({ source, from, to, target, position, width, net, reversed }) => {
    const ref = source && !source.expression ? { kind: "net", name: source.canonical, label: from,
      signalRange: { signalId: source.signalId, left: source.left, right: source.right } } : null;
    const destination = target && net && !target.expression && target.label === to ? { kind: "net", name: net, label: to } : null;
    const slots = position == null ? "—" : width > 1 ? `${position}–${position + width - 1}` : String(position);
    return `<tr><td>${renderTarget(ref, from)}</td><td>${renderTarget(destination, to)}${reversed ? " (reversed)" : ""}</td>
      <td>${escapeHtml(slots)}</td></tr>`;
  });
  return `<section class="connection-section" data-signal-sources><h3>Signal sources</h3>
    <div data-inspection-list="signal-sources">${table}</div></section>`;
}

function renderBusMapping(mapping, pages = {}) {
  if (!mapping?.rows.length) return "";
  const title = mapping.kind === "split" ? "Bus Split" : "Bus Join";
  const table = inspectionTable(pages, { ref: "bus-mapping", rows: mapping.rows, label: title + " bit mapping",
    columns: ["Pin", "Bus bits", "Signal", "Connected"], wrap: true }, (row, index, ctx) =>
    `<tr${row.pin == null ? "" : ` data-bus-mapping-pin="${escapeAttr(row.pin)}"`}>
    <th scope="row"><code>${escapeHtml(row.pin ?? "—")}</code><br>${escapeHtml(row.direction)}</th>
    <td><code>${escapeHtml(row.bits || "—")}</code></td>
    <td>${renderNet(row, "bus-nets:" + row.pin, ctx)}</td>
    <td>${row.peerTargets?.length > 1
      ? renderLinks(row.peerTargets, "-", "bus-peers:" + row.pin, ctx)
      : renderTarget(row.peerTarget, busConnectionStatus.get(row.status) ?? "-")}</td>
  </tr>`);
  return `<section class="connection-section" data-bus-mapping="${escapeAttr(mapping.kind)}">
    <h3>${title} <span class="connection-scope-label">Bit mapping</span></h3>
    <div data-inspection-list="bus-mapping">${table}</div>
  </section>`;
}

function renderHierarchyConnections(connections, pages = {}) {
  if (!connections?.length) return "";
  const table = inspectionTable(pages, { ref: "hierarchy", rows: connections,
    label: "Parent occurrence connections table", style: "hierarchy-connection-table",
    columns: ["Scope", "Boundary", "Dir", "Connected"], wrap: true }, connection => `<tr>
    <td><span class="hierarchy-scope-badge">${escapeHtml(connection.scope)}</span></td>
    <td><code>${escapeHtml(connection.boundary)}</code></td>
    <td>${escapeHtml(connection.portDirection)} · ${escapeHtml(connection.flow)}</td>
    <td>${renderTarget(connection.target, connection.reason)}</td>
  </tr>`);
  return `<section class="connection-section hierarchy-connection-section" tabindex="-1">
    <h3>Hierarchy <span class="connection-scope-label">Parent occurrence</span></h3>
    <div class="hierarchy-connection-note">Crosses the current module boundary to its parent occurrence.</div>
    <div data-inspection-list="hierarchy">${table}</div>
  </section>`;
}

function renderLinks(targets, fallback, group, pages) {
  return `<div data-inspection-list="${escapeAttr(group)}">${renderTargets(targets, fallback, group, pages)}</div>`;
}

function renderTargets(targets, fallback, group, pages = {}) {
  if (!targets?.length) return renderTarget(null, fallback);
  if (pages?.links) return pages.links(targets, group);
  const { pager, items } = getPage(targets, group, pages, INSPECTION_TARGET_PAGE_SIZE);
  return pager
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

function bindObjectDetailsPanel(container, inspection, onFailure, blocks) {
  const annotations = new Map(blocks.filter(block => block.group).map(block => [block.group, block]));
  const definition = blocks.find(block => block.kind === "definition");
  const { rows, pinGroups, displaySegment, expressionDrivers = [] } = readPresentation(inspection);
  const primary = pinGroups || rows;
  const connectionAt = index => index < primary.length ? primary[index] : expressionDrivers[index - primary.length];
  const totals = {
    connections: rows.length, "expression-drivers": expressionDrivers.length, hierarchy: inspection.hierarchyConnections?.length,
    "pin-signals": inspection.pinSignals?.length, "bus-mapping": inspection.busMapping?.rows?.length,
    "signal-sources": inspection.busIdentity?.segments?.length
  };
  for (const [group, block] of annotations) totals[group] = block.count;
  bindInspectionLists(container, { connectionAt, onFailure, totals,
    render(list, group, tab, pages, expanded) {
      // Only replace the requested list. Route, Timing, Adjust and other
      // controls in the same section retain their handlers.
      if (!group) {
        list.innerHTML = renderDefinitionRows(definition.details);
      } else if (annotations.has(group)) {
        list.innerHTML = annotations.get(group).render(pages);
      } else if (group === "pin-signals") {
        list.innerHTML = renderPinSignals(inspection.pinSignals, pages, tab === "connections" ? pinGroups : null, expanded);
      } else if (group === "bus-mapping") {
        list.parentElement.outerHTML = renderBusMapping(inspection.busMapping, pages);
      } else if (group === "signal-sources") {
        list.parentElement.outerHTML = renderSignalSources(inspection.busIdentity.segments, pages);
      } else if (group === "connections") {
        list.parentElement.outerHTML = renderConnections(rows, pages, expanded, { displaySegment });
      } else if (group === "expression-drivers") {
        list.parentElement.outerHTML = renderConnections(expressionDrivers, pages, expanded,
          { expressions: true, offset: primary.length });
      } else if (group === "hierarchy") {
        list.parentElement.outerHTML = renderHierarchyConnections(inspection.hierarchyConnections, pages);
      } else {
        const [kind, rawIndex, bitIndex] = group.split(":");
        const index = Number(rawIndex);
        if (kind === "traversal") {
          const item = inspection.traversal?.[index];
          if (item) list.innerHTML = renderTargets(item.immediateTargets, "-", group, pages);
          return;
        }
        let row = kind.startsWith("bus-")
          ? inspection.busMapping?.rows.find(row => row.pin === rawIndex) : connectionAt(index);
        if (kind === "bit-peers") row = row?.bitDetails?.[Number(bitIndex)];
        if (!row) return;
        if (kind === "connection-bits") list.innerHTML = renderConnectionBitDetails(row.bitDetails, index, pages);
        else if (kind === "nets" || kind === "bus-nets") list.innerHTML = renderTargets(row.netTargets, row.net, group, pages);
        else list.innerHTML = renderTargets(row.peerTargets, row.peers, group, pages);
      }
    }
  });
}
