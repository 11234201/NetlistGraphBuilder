import { escapeAttr, escapeHtml, renderDefinitionRows } from "./html.js";
import { aigObjectLabel } from "./aig_object_label.js";
import { aigDefinitionRef } from "../contracts/aig_identity.js";
import { AIG_PANEL_PAGE_SIZE, aigFilter, aigList, aigTabs } from "./aig_panel_display.js";
import { analysisRange } from "./analysis_display.js";
import { matchedPosition } from "./list_window.js";
import { nameRows, objectRows } from "./aig_navigator_rows.js";
import { renderAigStructureNavigator, renderAigStructureInspector, renderAigStructureMembership } from "./aig_structure_panels.js";

export { AIG_PANEL_PAGE_SIZE };

// The document query owns the indexes. Selection changes reuse the last
// filtered/sorted result instead of scanning the model on every click.
const panelIndexes = new WeakMap();

export function renderAigNavigator(workspace, options = {}) {
  if (!workspace?.document?.model) return '<p class="details-empty">Open an ABC AIG DOT or two-input BLIF file.</p>';
  const entries = [["design", "Design"], ["objects", "Objects"], ["analysis", "Analysis"], ["path", "Path"]];
  if (workspace.document.model.nameMappings?.length) entries.push(["names", "Names"]);
  const tab = entries.some(([id]) => id === options.tab) ? options.tab : "design";
  const tabs = aigTabs("nav-tab", "AIG Navigator", entries, tab);
  if (tab === "path") return tabs;
  if (tab === "names") return `${tabs}<section data-aig-nav-content="names">${renderNames(workspace, options)}</section>`;
  return `${tabs}<section data-aig-nav-content="${tab}">${tab === "design"
    ? renderDesign(workspace, options) : tab === "analysis" ? renderAigStructureNavigator(workspace, options.structure) : renderObjects(workspace, options)}</section>`;
}

export function renderAigInspector(workspace, options = {}) {
  const structure = renderAigStructureInspector(workspace, options.structure, options.selectedId);
  if (structure) return structure;
  const selected = workspace?.query?.getObject(options.selectedId);
  const tab = ["analysis", "source"].includes(options.tab) ? options.tab : "connections";
  const tabs = aigTabs("inspector-tab", "AIG Inspector", [["connections", "Connections"], ["analysis", "Analysis"], ["source", "Source"]], tab);
  if (!selected) return `${tabs}<p class="details-empty">Select an object, or press / to search by ID or mapped name.</p>`;
  const isEdge = workspace.query.edgeById.has(selected.id);
  const name = isEdge ? edgeLabel(selected, workspace.query) : selected.label;
  const type = isEdge ? "Logical edge" : kindLabel(selected.kind);
  const definition = aigDefinitionRef(selected);
  const copyId = definition?.id ?? selected.id;
  const copyKind = definition ? "definition" : "normalized";
  const chosen = workspace.document.model.nameMappings?.[options.mappingIndex];
  const mapping = chosen?.nodeId === selected.id ? chosen : options.mappingIndex == null
    ? selected.primaryNameMapping || selected.nameMappings?.[0] : null;
  const generatedFor = selected.sourceRefs?.find(ref => ref.generatedFor)?.generatedFor;
  const header = `<header class="inspector-object-header" data-aig-inspected-id="${escapeAttr(selected.id)}">
    <div class="inspector-object-name"><strong title="${escapeAttr(name)}">${escapeHtml(name)}</strong>${copyButton(copyId, null, copyKind)}</div>
    <dl class="stats-list">${renderDefinitionRows([["Type", type], ["File", workspace.document.name], ["Object ID", selected.id],
      ...(definition && definition.id !== name ? [["Definition", definition.id]] : []),
      ...(mapping ? [[mapping.conflict ? "Conflicting mapped name" : selected.primaryNameMapping?.signalId === mapping.signalId ? "Mapped name" : "Mapped alias", mapping.name],
        ["BLIF signal", mapping.signalId], ["Use", mapping.usage === "output" ? "Output port" : "Driver"],
        ["Mapping polarity", mapping.inverted ? "Inverted" : "Positive"]] : []),
      ...(generatedFor ? [["Generated for .names", generatedFor]] : [])])}</dl>
  </header>`;
  const content = tab === "analysis" ? renderAnalysis(workspace, selected, isEdge, options)
    : tab === "source" ? renderSource(selected, isEdge, options)
      : renderConnections(workspace, selected, isEdge, options);
  const sections = tab === "connections" && !isEdge ? connectionControls(workspace.document.analysis, selected.id, options)
    : tab === "source" && selected.sourceRefs?.length && selected.nameMappings?.length
    ? `<div class="aig-section-actions" role="group" aria-label="Source sections">
      <button type="button" class="selection-link" data-aig-source-section="source-refs">Sources (${selected.sourceRefs.length})</button>
      <button type="button" class="selection-link" data-aig-source-section="source-mappings">Mapped names (${selected.nameMappings.length})</button></div>` : "";
  return `<div class="aig-inspector-context">${header}${tabs}${sections}</div><section data-aig-inspector-content="${tab}">${content}</section>`;
}

export function revealAigNavigatorSelection(workspace, options, selectedId, fanoutThreshold = options?.fanoutThreshold) {
  let next = { ...options, tab: "objects" };
  let { context, type, analysisFilter, threshold } = getObjectView(workspace, { ...next, fanoutThreshold });
  if (!context.query.nodeById.has(selectedId)) return next;
  if (context.objects.findKey(selectedId) < 0) {
    const node = context.query.nodeById.get(selectedId);
    if (!matchesType(type, node.kind)) next.type = "all";
    if (!matchesAnalysis(workspace, analysisFilter, threshold, node)) next.analysisFilter = "all";
    if (next.query && !context.objects.matches(node)) next.query = "";
    ({ context } = getObjectView(workspace, { ...next, fanoutThreshold }));
  }
  return { ...next, page: Math.floor(context.objects.findKey(selectedId) / AIG_PANEL_PAGE_SIZE) };
}

function getIndexes(workspace) {
  let context = panelIndexes.get(workspace.query);
  if (!context) {
    context = { query: workspace.query, fanoutCounts: new Map() };
    panelIndexes.set(workspace.query, context);
  }
  return context;
}

function thresholdOf(options) {
  const value = Number(options.fanoutThreshold);
  return Number.isFinite(value) ? Math.max(1, Math.floor(value)) : 2;
}

function renderDesign(workspace, options) {
  const { name, format, analysis, levelFile } = workspace.document;
  const threshold = thresholdOf(options);
  const context = getIndexes(workspace);
  let highFanout = context.fanoutCounts.get(threshold);
  if (highFanout === undefined) {
    highFanout = Object.values(analysis.fanout).filter((count) => count >= threshold).length;
    // A user may enter arbitrary thresholds; keep this presentation cache bounded.
    if (context.fanoutCounts.size >= 8) context.fanoutCounts.clear();
    context.fanoutCounts.set(threshold, highFanout);
  }
  const counts = analysis.counts;
  return `<h3 title="${escapeAttr(name)}">${escapeHtml(name)}</h3><dl class="stats-list">${renderDefinitionRows([
    ["Format", ["dot", "abc-dot"].includes(format) ? "ABC AIG DOT" : "Two-input BLIF"], ["Inputs (PI)", counts.pi], ["AND", counts.and],
    ["Outputs (PO)", counts.po], ["Constants", counts.constant], ["Logical edges", counts.edges],
    ["Inverted edges", counts.invertedEdges], [levelFile ? "Maximum output level" : "Maximum AND depth", analysis.depth],
    ...(levelFile ? [["Level file", levelFile.name], ["Reported points", levelFile.pointCount]] : []),
    ["Critical nodes", analysis.criticalNodes.length], ["Critical edges", analysis.criticalEdges.length],
    [`Fanout ≥ ${threshold}`, highFanout]
  ])}</dl>${levelFile ? '<button type="button" class="mini-button" data-aig-remove-level>Remove levels</button>' : ""}`;
}

const matchesType = (type, kind) => type === "all" || type === kind || type === "ports" && ["pi", "po"].includes(kind);
const matchesAnalysis = (workspace, filter, threshold, entry) =>
  (filter !== "critical" || workspace.query.criticalNodes.has(entry.id)) &&
  (filter !== "fanout" || (workspace.document.analysis.fanout[entry.id] || 0) >= threshold);

function getObjectView(workspace, options) {
  const context = getIndexes(workspace);
  const type = ["all", "pi", "po", "and", "constant"].includes(options.type) ? options.type : "ports";
  const query = String(options.query || "");
  const analysisFilter = ["critical", "fanout"].includes(options.analysisFilter) ? options.analysisFilter : "all";
  const sort = ["depth", "fanout"].includes(options.sort) ? options.sort : "name";
  const threshold = thresholdOf(options);
  const baseKey = JSON.stringify([type, analysisFilter, sort, analysisFilter === "fanout" && threshold]);
  objectRows(workspace, context, { baseKey, query, sort, eligible: entry =>
    matchesType(type, entry.kind) && matchesAnalysis(workspace, analysisFilter, threshold, entry) });
  return { context, type, query, analysisFilter, sort, threshold };
}

function renderObjects(workspace, options) {
  const { context, type, query, analysisFilter, sort, threshold } = getObjectView(workspace, options);
  const { analysis, levelFile } = workspace.document;
  const { objects } = context;
  const { base } = objects;
  const selected = context.query.nodeById.get(options.selectedId);
  const selectedPosition = objects.findKey(selected?.id);
  const excluded = selected && selectedPosition < 0;
  function renderObject(index) {
    const entry = objects.at(index);
    const node = context.query.nodeById.get(entry.id);
    const current = entry.id === options.selectedId;
    return `<li><button type="button" class="module-hierarchy-link${current ? " is-current" : ""}" data-aig-select="${escapeAttr(entry.id)}" title="${escapeAttr(entry.label)}"${current ? ' aria-current="true"' : ""}>
      <span>${escapeHtml(entry.label)}</span> <small>${entry.detail ? escapeHtml(entry.detail) + " · " : ""}${escapeHtml(kindLabel(entry.kind))} · ${levelFile ? "topology level" : "depth"} ${escapeHtml(node.level)} · fanout ${escapeHtml(analysis.fanout[entry.id] || 0)}${outsideScope(workspace.visibleNodeIds, node.id, workspace.path?.nodeIds)}</small>
    </button></li>`;
  }
  const rows = aigList(options, {
    id: "objects", ref: "navigator", label: "Objects", page: options.page,
    tag: "ul", className: "module-hierarchy-tree aig-object-list", estimate: 44,
    count: objects.count, work: objects.work, keyAt: objects.keyAt, renderRow: renderObject,
    findKey: objects.findKey, selectedIndex: selectedPosition, revealLabel: "Show selection",
    criteria: context.baseKey, filter: query, filterField: "query",
    maxNumber: base.length, rowNumber: objects.rowNumber, findNumber: objects.findNumber
  });
  return `<div class="aig-object-filters">
    <label>Name or source ID <input type="search" data-aig-filter="query" value="${escapeAttr(query)}" autocomplete="off"></label>
    ${aigFilter("type", "Type", [["ports", "Inputs / outputs"], ["all", "All objects"], ["pi", "Inputs"], ["po", "Outputs"], ["and", "AND"], ["constant", "Constants"]], type)}
    ${aigFilter("analysisFilter", "Analysis", [["all", "All"], ["critical", "Critical path"], ["fanout", `Fanout ≥ ${threshold}`]], analysisFilter)}
    ${aigFilter("sort", "Sort", [["name", "Name"], ["depth", levelFile ? "Topology level (highest first)" : "Depth (highest first)"], ["fanout", "Fanout (highest first)"]], sort)}
    ${excluded ? `<p class="details-empty">Current selection is outside the filter. <button type="button" data-aig-show-selection="${escapeAttr(selected.id)}">Show selection</button></p>` : ""}
    <p>${objects.count} objects${query ? ' of ' + base.length + ' <button type="button" class="selection-link" data-aig-clear="query">Clear filter</button>' : ""}</p>
  </div><div class="aig-nav-scroll">${objects.count ? "" : '<p class="details-empty">No matching objects.</p>'}${rows}</div>`;
}

function outsideScope(visible, id, path) {
  if (path && !path.has(id)) return " · outside Show Path";
  return visible && !visible.has(id) ? " · outside Focused" : "";
}

export function readAigNavigatorPage(workspace, options) {
  const entries = options.tab === "names" ? nameRows(workspace, getIndexes(workspace), options.nameQuery)
    : getObjectView(workspace, options).context.objects;
  const { page, start, end } = analysisRange(entries.count, options.page, AIG_PANEL_PAGE_SIZE);
  return { page: page + 1, total: entries.count, entries: Array.from({ length: end - start }, (_, i) => entries.at(start + i)) };
}

function renderNames(workspace, options) {
  const names = nameRows(workspace, getIndexes(workspace), options.nameQuery);
  const { order: nameIndices, original } = names;
  const all = workspace.document.model.nameMappings;
  const current = options.mappingIndex ?? workspace.query.mappingIndex?.(options.selectedId) ?? -1;
  const selectedIndex = matchedPosition(nameIndices, current);
  const filter = String(options.nameQuery || "");
  function renderName(index) {
    const row = names.at(index);
    const node = workspace.query.nodeById.get(row.nodeId);
    const target = node ? `<button type="button" class="selection-link" data-aig-mapping-index="${original(index)}" data-aig-select="${escapeAttr(node.id)}"${index === selectedIndex ? ' aria-current="true"' : ""}>${escapeHtml(node.id)}</button>${outsideScope(workspace.visibleNodeIds, node.id, workspace.path?.nodeIds)}`
      : "No corresponding node";
    const usage = row.usage === "unknown" ? "Undeclared" : row.usage === "output" ? "Output port" : "Driver";
    return `<tr><td>${escapeHtml(row.signalId)} → ${target}
      <div>${escapeHtml(row.name)} ${copyButton(row.name)}</div>
      <small>${usage}${row.inverted ? " · inverted" : ""}${row.conflict ? " · conflicting names" : ""} · line ${escapeHtml(row.line)}</small></td></tr>`;
  }
  const rows = aigList(options, {
    id: "names", ref: "navigator", label: "Names", page: options.page, count: names.count, work: names.work, estimate: 76,
    filter, filterField: "nameQuery", selectedIndex, renderRow: renderName,
    tag: "table", className: "aig-name-records", header: "<thead><tr><th>BLIF ID → Canvas ID · Mapped name</th></tr></thead>",
    keyAt: original, maxNumber: all.length, rowNumber: i => original(i) + 1,
    findNumber: n => matchedPosition(nameIndices, n - 1)
  });
  return `<div class="aig-object-filters"><label>Filter names <input type="search" data-aig-filter="nameQuery" value="${escapeAttr(filter)}"></label>
    <p>${names.count} mappings${filter ? ' of ' + all.length + ' <button type="button" class="selection-link" data-aig-clear="nameQuery">Clear filter</button>' : ""}</p>
    ${current >= 0 && selectedIndex < 0 ? `<p>Current mapping outside the filter. <button type="button" data-aig-show-mapping="${current}">Show selection</button></p>` : ""}</div>
    <div class="aig-nav-scroll">${names.count ? "" : '<p class="details-empty">No matching names.</p>'}${rows}</div>`;
}

const directionOf = options => ["fanin", "fanout"].includes(options.connectionDirection) ? options.connectionDirection : "all";

function connectionControls(analysis, id, options) {
  const direction = directionOf(options);
  const choices = [["all", "All"], ["fanin", `Fanin (${analysis.incoming[id]?.length || 0})`],
    ["fanout", `Fanout (${analysis.outgoing[id]?.length || 0})`]];
  const controls = choices.map(([value, label]) => `<button type="button" class="mini-button" data-aig-connection-direction="${value}" aria-pressed="${direction === value}">${label}</button>`).join("");
  return `<div class="aig-section-actions" role="group" aria-label="Connection direction">${controls}</div>`;
}

function renderConnections(workspace, object, isEdge, options) {
  const { query } = workspace;
  const { analysis } = workspace.document;
  if (isEdge) return renderEdgeDetails(object, query);
  const allIn = analysis.incoming[object.id] || [];
  const allOut = analysis.outgoing[object.id] || [];
  const direction = directionOf(options);
  const incoming = direction === "fanout" ? [] : allIn;
  const outgoing = direction === "fanin" ? [] : allOut;
  const count = incoming.length + outgoing.length;
  const keyAt = i => i < incoming.length ? incoming[i] : outgoing[i - incoming.length];
  const textAt = i => {
    const edge = query.edgeById.get(keyAt(i));
    const end = query.nodeById.get(i < incoming.length ? edge.source : edge.target);
    return [edge.id, edge.source, edge.target, end.label, ...(end.sourceRefs || []).map(ref => ref.id),
      ...(end.nameMappings || []).map(row => row.name), "slot", edge.slot, edge.inverted ? "inverted" : "positive",
      query.criticalEdges.has(edge.id) ? "critical" : ""].join(" ");
  };
  function renderRow(index) {
    const isIncoming = index < incoming.length;
    const edge = query.edgeById.get(keyAt(index));
    return `<tr><td>${isIncoming ? "Fanin" : "Fanout"}</td><td>${nodeButton(query.nodeById.get(edge.source), query, isIncoming)} → ${nodeButton(query.nodeById.get(edge.target), query, !isIncoming)}${outsideScope(workspace.visibleEdgeIds, edge.id, workspace.path?.edgeIds)}
      <div class="aig-connection-meta"><button type="button" class="selection-link" data-aig-select="${escapeAttr(edge.id)}">Slot ${escapeHtml(edge.slot)}</button>
      <span>${edge.inverted ? "Inverted" : "Positive"}</span>${query.criticalEdges.has(edge.id) ? "<strong>Critical</strong>" : ""}</div></td></tr>`;
  }
  return count ? aigList(options, {
    id: "connections-" + direction, ref: "inspector", owner: "objectId", criteria: object.id,
    count, keyAt, textAt, renderRow, label: "AIG connections", placeholder: "Filter endpoint or slot", estimate: 52,
    page: direction === "all" ? options.page : 0, archiveOffset: direction === "fanout" ? allIn.length : 0,
    tag: "table", className: "connection-table aig-connections",
    header: "<thead><tr><th>Direction</th><th>Endpoints</th></tr></thead>"
  }) : '<p class="details-empty">No connections.</p>';
}

function renderEdgeDetails(edge, query) {
  return `<dl class="stats-list">${renderDefinitionRows([["Input slot", edge.slot], ["Polarity", edge.inverted ? "Inverted (dashed)" : "Positive"], ["Logical critical path", query.criticalEdges.has(edge.id) ? "Yes" : "No"]])}</dl>
    <p>Source ${nodeButton(query.nodeById.get(edge.source), query)}</p><p>Target ${nodeButton(query.nodeById.get(edge.target), query)}</p>`;
}

function renderAnalysis(workspace, object, isEdge, options) {
  const { analysis, levelFile } = workspace.document;
  const { query } = workspace;
  const threshold = thresholdOf(options);
  const rows = isEdge ? [["Logical critical edge", query.criticalEdges.has(object.id) ? "Yes" : "No"],
    [levelFile ? "Source topology level" : "Source depth", query.nodeById.get(object.source).level],
    [levelFile ? "Target topology level" : "Target depth", query.nodeById.get(object.target).level], ["Polarity", object.inverted ? "Inverted" : "Positive"]]
    : [[levelFile ? "Topology level" : "AND depth", object.level], ["Fanout references", analysis.fanout[object.id] || 0], ["Logical critical path", query.criticalNodes.has(object.id) ? "Yes" : "No"],
      ["High fanout threshold", threshold], ["Threshold reached", (analysis.fanout[object.id] || 0) >= threshold ? "Yes" : "No"]];
  const report = object.levelReport;
  const reported = report ? `<h4>Level report</h4><dl class="stats-list">${renderDefinitionRows([
    ["Reported AT level", report.at ?? "—"], ["Reported RT level", report.rt ?? "—"],
    [report.slackDerived ? "Slack level (RT − AT)" : "Reported Slack level", report.slack ?? "—"]
  ])}</dl>` : "";
  return `<h4>Whole design topology</h4><dl class="stats-list">${renderDefinitionRows(rows)}</dl>${reported}
    ${renderAigStructureMembership(workspace, object, options.structure)}${renderCiInputData(object, options)}`;
}

function renderCiInputData(object, options) {
  const data = object.ciInputData;
  if (!data) return "";
  const count = data.fields.length;
  const long = count > AIG_PANEL_PAGE_SIZE;
  const expanded = !long || Boolean(options.ciExpanded);
  const rows = aigList(options, {
    id: "ci-fields", ref: "inspector", owner: "objectId", criteria: object.id, folded: !expanded, disclosure: long,
    label: "CI input fields", page: options.page, count, estimate: 56, keyAt: i => i,
    tag: "table", className: "connection-table", header: "<thead><tr><th>Column</th><th>Original value</th></tr></thead>",
    placeholder: "Filter field or original value", textAt: count > 8 ? i => data.fields[i].name + " " + data.fields[i].value : undefined,
    renderRow(index) {
      const { name, value } = data.fields[index];
      return `<tr><th scope="row">${escapeHtml(name)}</th><td><code class="aig-ci-value">${escapeHtml(value)}</code>${copyButton(value, { name, index })}</td></tr>`;
    }
  });
  const fields = !long ? `<h5>Original fields (${count})</h5>`
    : `<button type="button" class="selection-link" data-aig-ci-toggle aria-expanded="${expanded}" aria-controls="aigCiFields">
        ${expanded ? "Hide" : "Show"} original fields (${count})</button>`;
  return `<section data-aig-ci-input><h4>CI input data</h4>
    <dl class="stats-list">${renderDefinitionRows([["Source CI", data.ci], ["Level file", data.sourceName], ["Line", data.line]])}</dl>
    <h5>Parsed initial level</h5>
    <dl class="stats-list">${renderDefinitionRows([["Input newCiLv", data.newCiLv]])}</dl>
    <p>Only newCiLv sets the initial level. Other columns are display-only.</p>
    ${fields}
    <div id="aigCiFields"${expanded ? "" : " hidden"}>${rows}</div></section>`;
}

function renderSource(object, isEdge, options) {
  const refs = object.sourceRefs || [];
  const mappings = object.nameMappings || [];
  const { page, start } = analysisRange(Math.max(refs.length, mappings.length), options.page, AIG_PANEL_PAGE_SIZE);
  const group = { ref: "inspector", sourceGroup: true, owner: "objectId", criteria: object.id,
    tag: "ul", className: "aig-source-list" };
  const sources = refs.length ? aigList(options, {
    ...group, id: "source-refs", label: "Source references", count: refs.length, estimate: 135, page: start < refs.length ? page : 0,
    keyAt: i => JSON.stringify([refs[i].id, i]),
    textAt(i) {
      const ref = refs[i];
      return [ref.id, ref.label, ref.generatedFor, ref.targetId, ref.slot, ref.line, ref.column, ref.inverted ? "inverted" : "positive"].join(" ");
    },
    renderRow(i) {
      const ref = refs[i];
      return `<li><code>${escapeHtml(ref.label || ref.id)}</code>${copyButton(ref.label || ref.id)}
        <dl class="stats-list">${renderSourceRows(ref, isEdge)}</dl></li>`;
    }
  }) : '<p class="details-empty">No source location is available for this derived object.</p>';
  const names = mappings.length ? aigList(options, {
    ...group, id: "source-mappings", label: "Mapped names", count: mappings.length, estimate: 55, page: start < refs.length ? 0 : page,
    keyAt: i => JSON.stringify([mappings[i].signalId, i]),
    textAt: i => [mappings[i].signalId, mappings[i].name, mappings[i].line].join(" "),
    renderRow(i) {
      const row = mappings[i];
      return `<li>${escapeHtml(row.signalId)} → ${escapeHtml(row.name)}${copyButton(row.name)} · ${row.inverted ? "Inverted" : "Positive"} · line ${escapeHtml(row.line)}${row.conflict ? " · conflicting names" : ""}</li>`;
    }
  }) : "";
  return `<p>Normalized ID <code>${escapeHtml(object.id)}</code>${copyButton(object.id)}</p>${sources}${names ? `<h4>Mapped names</h4>${names}` : ""}`;
}

function renderSourceRows(ref, isEdge) {
  const rows = [];
  if (ref.generatedFor) rows.push(["Generated for .names", ref.generatedFor]);
  if (isEdge) rows.push(["Target source ID", ref.targetId], ["Source input slot", ref.slot],
    ["Source edge polarity", ref.sourceInverted ? "Inverted" : "Positive"]);
  rows.push(["Position", ref.line ? `line ${ref.line}${ref.column ? `, column ${ref.column}` : ""}` : "Not supplied"],
    [isEdge ? "Normalized edge polarity" : "Alias polarity", ref.inverted ? "Inverted" : "Positive"]);
  const copy = ref.label && ref.label !== ref.id ? copyButton(ref.id) : "";
  return `<dt>Source ID</dt><dd><code>${escapeHtml(ref.id)}</code>${copy}</dd>` + renderDefinitionRows(rows);
}

function nodeButton(node, query, primary = false) {
  const label = aigObjectLabel(node);
  const title = query.objectTitle?.(node.id, label) ?? label;
  return `<button type="button" class="selection-link"${primary ? " data-list-primary" : ""} data-aig-select="${escapeAttr(node.id)}" title="${escapeAttr(title)}">${escapeHtml(label)}</button>`;
}

function copyButton(text, field, kind) {
  const label = field ? `Copy original value for ${field.name}` : kind === "normalized" ? "Copy normalized ID"
    : kind === "definition" ? "Copy definition name" : "Copy full name or source ID";
  const metadata = field ? ` data-aig-ci-field="${field.index}"` : kind ? ` data-aig-copy-kind="${kind}" title="${label}"` : "";
  return `<button type="button" class="mini-button" data-aig-copy="${escapeAttr(text)}"${metadata} aria-label="${escapeAttr(label)}">${kind === "normalized" ? "Copy ID" : "Copy"}</button>`;
}

function kindLabel(kind) {
  return { pi: "Input", po: "Output", and: "AND", constant: "Constant" }[kind] || kind;
}

function edgeLabel(edge, query) {
  return `${query.nodeById.get(edge.source).label} → ${query.nodeById.get(edge.target).label} [${edge.slot}]`;
}
