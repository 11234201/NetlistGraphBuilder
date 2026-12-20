import { PATH_LEVELS_UNAVAILABLE, pathBoundaryReportLines, pathConnectionText, pathDisplayExplanation,
  pathReferenceSummary, pathReportName } from "../contracts/show_path.js";
import { escapeHtml } from "./html.js";
import { defaultPathReportSort, pathRowDistances } from "./show_path_report_model.js";

// Keep the virtual window and the CSS row box on the same fixed height.
export const PATH_REPORT_ROW_HEIGHT = 36;

export function hasPathDraftChanges(draft, query) {
  if (Boolean(draft?.acrossHierarchy) !== Boolean(query?.acrossHierarchy) ||
      draft?.rootModuleName !== query?.rootModuleName ||
      JSON.stringify(draft?.through || []) !== JSON.stringify(query?.through || [])) return true;
  return ["starts", "ends"].some((side) => {
    const saved = new Set(query?.[side] || []), edited = draft?.[side] || [];
    return saved.size !== edited.length || edited.some((key) => !saved.has(key));
  });
}

function levelRange(range, blankUnreachable = false) {
  if (range.status === "unavailable") return "—";
  if (range.status !== "known") return range.status === "unreachable" && blankUnreachable ? "—" : range.status;
  const { min, max } = range;
  return (min === max ? String(min) : `${min}…${max}`) + (min === 1 && max === 1 ? " level" : " levels");
}

function querySide(keys, labelFor, automatic, count) {
  if (!keys?.length) return `${automatic} (${count})`;
  const names = keys.slice(0, 3).map(labelFor);
  return names.join(", ") + (keys.length > 3 ? ` +${keys.length - 3} more` : "");
}

function objectName(row) {
  return row.name && row.name !== row.label ? row.name + " → " + row.label : row.label;
}

export function pathReportRowKey(row) {
  return JSON.stringify([row.key || "", row.id || "", row.displayId || ""]);
}

function visibility(current, row) {
  if (row.distancesAvailable === false && !row.displayId) return "not drawn";
  return current.visible(row.displayId) ? "visible" : current.path.nodeIds.has(row.displayId) ? "outside Focused" : "not in path";
}

export function renderPathReportRows({ current, section, rows, sourceLevels, offset = 0, selectedId = null, total = rows.length }) {
  return rows.map((row, i) => {
    const name = objectName(row), distances = pathRowDistances(row, sourceLevels, section);
    const primary = section === "starts" ? distances.to : distances.from;
    const key = pathReportRowKey(row);
    const reachability = !distances.reachable || primary.status === "unavailable" ? pathConnectionText(distances) : "";
    const state = distances.reachabilityUnknown ? "unknown" : primary.status;
    const value = (part) => primary.status === "known" ? primary[part] : "—";
    const metric = section === "boundaries"
      ? `<span class="path-boundary-description" title="${escapeHtml(row.description || "")}">${escapeHtml(row.description || "Display boundary")}</span>`
      : `<div class="path-level-values" aria-label="${escapeHtml((section === "starts" ? row.distanceLabel || "To end" : "From start") + ": " + levelRange(primary))}">` +
        `<span data-path-min>${escapeHtml(String(value("min")))}</span><span data-path-max>${escapeHtml(String(value("max")))}</span></div>`;
    return `<div class="path-row path-report-row" id="path-report-row-${offset + i}" role="option"` +
      ` aria-selected="${String(key === selectedId)}" aria-posinset="${offset + i + 1}" aria-setsize="${total}"` +
      ` data-path-action="select-row" data-index="${offset + i}" data-path-section="${escapeHtml(section)}" data-distance-status="${escapeHtml(state)}">` +
      `<div class="path-row-content"><strong class="path-object-name" title="${escapeHtml(pathReportName(row))}">${escapeHtml(row.identity && (section === "levels" || row.label !== row.name && row.name) ? pathReportName(row) : name)}</strong>${metric}` +
      `<div class="path-row-meta" title="${escapeHtml([reachability || (primary.status === "unknown" && section !== "boundaries" ? "unknown distance" : ""), visibility(current, row)].filter(Boolean).join(" · "))}">${reachability ? `<span class="path-reachability" data-connected="${distances.reachable}">${reachability}</span>` :
        section !== "boundaries" && primary.status === "unknown" ? '<span class="path-reachability">unknown distance</span>' : ""}` +
      `<span class="path-visibility">${visibility(current, row)}</span></div></div></div>`;
  }).join("");
}

export function renderPathReportDetail({ current, section, row, sourceLevels, button, index = 0 }) {
  if (!row) return "";
  const distances = pathRowDistances(row, sourceLevels, section);
  const detail = section === "boundaries" ? `<p title="${escapeHtml(row.description || "")}">${escapeHtml(row.description || "")}</p>` :
    `<dl class="path-metrics"><div><dt>${escapeHtml(row.distanceLabel || "To end")}</dt><dd>${escapeHtml(levelRange(distances.to))}</dd></div>` +
    `<div><dt>From start</dt><dd>${escapeHtml(levelRange(distances.from, true))}</dd></div></dl>`;
  return `<div class="path-detail-main"><strong class="path-detail-name" title="${escapeHtml(objectName(row))}">${escapeHtml(objectName(row))}</strong>` +
    `<div class="path-row-actions">${button("Copy", "copy", index)}` +
    `${current.visible(row.displayId) ? button(row.cutReason ? "Locate boundary" : "Locate", "locate", index) : ""}` +
    `${section === "starts" && row.reachable && row.distancesAvailable !== false ? button("From this start", "from", index) : ""}</div></div>` +
    `<div class="path-detail-facts">${detail}` +
    `<div class="path-detail-meta">${row.identity ? escapeHtml(row.identity) + " · " : ""}${row.boundary ? `<span>${escapeHtml(row.boundary)}</span> · ` : ""}` +
    `${!distances.reachable || row.distancesAvailable === false ? pathConnectionText(distances) + " · " : ""}` +
    `${visibility(current, row)}</div></div>`;
}

export function renderPathReportHeader({ section, distanceLabel = "To end" }) {
  if (section === "boundaries") return '<div class="path-report-column-head" data-path-section="boundaries"><span>Object</span><span>Description</span><span>State</span></div>';
  const direction = section === "starts" ? distanceLabel : "From start";
  return `<div class="path-report-column-head" title="${escapeHtml(direction)} · levels"><span class="path-column-name">Object <small>${escapeHtml(direction)}</small></span>` +
    `<span class="path-column-min" title="${escapeHtml(direction)} · shortest levels">Min levels</span>` +
    `<span class="path-column-max" title="${escapeHtml(direction)} · longest levels">Max levels</span><span class="path-column-state">State</span></div>`;
}

export function renderPathReport({ current, section, rows, sourceLevels, button, count = rows.length, total = count,
  sort = defaultPathReportSort(section, current.path), filter = "", offset = 0, selectedId = rows[0] ? pathReportRowKey(rows[0]) : null,
  selectedRow = rows.find((row) => pathReportRowKey(row) === selectedId), selectedIndex,
  unknownCount = 0, unreachableCount = 0 }) {
  const { path } = current;
  const namesOnly = section === "boundaries" || path.distancesAvailable === false;
  const query = current.query;
  // A hierarchical key carries its own label. Only local keys need the module index.
  let endpoints;
  function labelFor(key) {
    const label = current.hierarchy?.label(key, query?.rootModuleName);
    if (label) return label;
    endpoints ??= current.index().endpoints;
    return endpoints.get(key)?.label || key;
  }
  const through = query?.through?.length ? querySide(query.through, labelFor) + " → " : "";
  const queryText = querySide(query?.starts, labelFor, "Auto starts", path.startCount) + " → " +
    through + querySide(query?.ends, labelFor, "Auto ends", path.endCount);
  const status = path.status === "no-path" ? "No path" : path.status === "complete" ? "Complete" : "Partial";
  const notes = [...path.reasons, path.endpointsTruncated ? "Endpoint list truncated; sorting covers reported objects only." : "", ...(current.notes || [])].filter(Boolean);
  for (const [side, refs] of [["Starts", path.starts], ["Ends", path.ends]]) {
    if (!refs?.[0]?.identity || path.endpointsTruncated) continue;
    const summary = pathReferenceSummary(refs.map(row => row.displayId));
    if (summary) notes.push(side + " · " + summary);
  }
  if (current.exportBlocked) notes.push(current.exportBlocked);
  if (path.distancesAvailable === false) notes.unshift(PATH_LEVELS_UNAVAILABLE);
  const boundaryReport = pathBoundaryReportLines(path);
  const tabs = [
    ["starts", (path.automaticStarts ? "Auto starts" : "Starts") + ` (${path.startCount})`],
    ["ends", (path.automaticEnds ? "Auto ends" : "Ends") + ` (${path.endCount})`],
    ["levels", "Object levels"], ["boundaries", `Display boundaries (${current.boundaries.length})`]
  ].filter(([value]) => value !== "levels" || path.distancesAvailable !== false)
    .map(([value, label]) => `<button type="button" data-path-action="tab-${value}" data-index="0"` +
    ` aria-pressed="${section === value}" title="${escapeHtml(label)}" aria-label="${escapeHtml(label)}">` +
    `${escapeHtml(label)}</button>`);
  const options = namesOnly ? [["name-asc", "Name A–Z"], ["name-desc", "Name Z–A"]] : [
    ["longest-desc", "Longest ↓"], ["longest-asc", "Longest ↑"],
    ["shortest-asc", "Shortest ↑"], ["shortest-desc", "Shortest ↓"],
    ["name-asc", "Name A–Z"], ["name-desc", "Name Z–A"]];
  const empty = filter ? "No matching reported objects." : section === "boundaries" ? "No display boundaries in this view." : "No objects in this section.";
  const reportRows = renderPathReportRows({ current, section, rows, sourceLevels, offset, selectedId, total: count });
  const detailIndex = selectedIndex ?? offset + rows.indexOf(selectedRow);
  const detail = renderPathReportDetail({ current, section, row: selectedRow, sourceLevels, button, index: detailIndex });
  const explanation = `<div class="path-report-explanation"><details class="path-report-help"><summary>How to read levels</summary><p>Levels count traversed nodes, not time. A range is shortest…longest across the selected endpoints.</p>` +
    `<p>To selected/auto end: remaining levels to the query ends. From start: levels from the query starts, or the start chosen below.</p>` +
    (query?.acrossHierarchy
      ? "<p>The schematic shows the directed union through the selected occurrences and ordered through-points. Distance ranges are unavailable for this view.</p>"
      : "<p>Netlist follows current-level input-to-output connections. Each instance adds one level, including BUF/INV, registers, black boxes and module instances. Module contents are not expanded. This is structural connectivity, not a proof of Boolean activation or internal logic depth.</p>") +
    `<p>AIG counts AND nodes; inverted edges add no level. Counting begins after the start. Ambiguous directions, multiple drivers or missing connections can make a result partial. Cycles can make distances unknown.</p>` +
    `<p>Unknown means the distance cannot be determined. Unreachable means no connection. Not in path means the query excludes the object. Outside Focused means a path object is outside the visible view.</p>` +
    `<p>This is a sorted list of objects in a path union, not one ordered path. Use the arrow keys, Home and End to select a row; Enter locates a visible object.</p></details>` +
    (notes.length ? `<p class="path-report-notes">${escapeHtml(notes.join(" · "))}</p>` : "") +
    (boundaryReport.length ? `<details class="path-logic-boundaries"><summary>${escapeHtml(boundaryReport[0])}</summary>` +
      boundaryReport.slice(1).map((line) => `<p>${escapeHtml(line)}</p>`).join("") + "</details>" : "") +
    (section === "boundaries" ? `<p class="path-query-hint">${escapeHtml(pathDisplayExplanation(current.boundaries))}</p>` : "") + '</div>';
  return `<div class="path-report-controls"><p class="path-report-summary"><strong class="path-status" data-status="${escapeHtml(path.status)}">${status}</strong>` +
    ` · ${path.nodeIds.size} nodes · ${path.edgeIds.size} wires</p>` +
    `<p class="path-query-summary" title="${escapeHtml(queryText)}">Applied query: ${escapeHtml(queryText)}</p>` +
    (sourceLevels ? `<p class="path-distance-source"><span title="${escapeHtml(sourceLevels.label)}">From ${escapeHtml(sourceLevels.label)}</span> ${button("All starts", "all", 0)}</p>` : "") + '</div>' +
    `<div class="path-report-toolbar"><div class="path-tabs" role="group" aria-label="Path report sections">${tabs.join("")}</div>` +
    `<div class="path-report-tools"><input type="search" data-path-filter aria-label="Filter reported objects" placeholder="Filter reported objects" value="${escapeHtml(filter)}">` +
    `<select data-path-sort aria-label="Sort reported objects" title="Sort by ${escapeHtml(namesOnly ? "name" : section === "starts" ? "levels to end" : "levels from start")}">${options.map(([value, label]) =>
      `<option value="${value}"${value === sort ? " selected" : ""}>${label}</option>`).join("")}</select></div></div>` +
    `<p class="path-report-count" data-path-count role="status">${count} of ${total} reported` +
    `${unknownCount ? ` · ${unknownCount} unknown` : ""}${unreachableCount ? ` · ${unreachableCount} unreachable` : ""}</p>` +
    `<div class="path-report-list" role="region" aria-label="Path report results">${explanation}` +
    renderPathReportHeader({ section, distanceLabel: rows[0]?.distanceLabel || (path.automaticEnds ? "To auto ends" : "To selected ends") }) +
    `<div class="path-report-items" role="listbox" tabindex="0" aria-label="Reported path objects">` +
    `${reportRows || `<p class="path-report-empty">${empty}</p>`}</div></div>` +
    `<div class="path-report-detail">${detail}</div><div class="path-report-footer">${button("Copy list", "copy-report", 0)}` +
    (current.exportBlocked ? `<button type="button" disabled data-path-action="export" title="${escapeHtml(current.exportBlocked)}">Export SVG</button>` :
      button("Export SVG", "export", 0)) + button("Edit query", "edit-query", 0) + "</div>";
}
