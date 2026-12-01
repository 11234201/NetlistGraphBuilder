import { pathBoundaryReportLines } from "../contracts/show_path.js";
import { escapeHtml } from "./html.js";

export function hasPathDraftChanges(draft, query) {
  return ["starts", "ends"].some((side) => {
    const saved = new Set(query?.[side] || []), edited = draft?.[side] || [];
    return saved.size !== edited.length || edited.some((key) => !saved.has(key));
  });
}

function levelRange(min, max) {
  if (min == null) return "—";
  return (min === max ? String(min) : `${min}…${max}`) + (min === 1 && max === 1 ? " level" : " levels");
}

function querySide(keys, endpoints, automatic, count) {
  if (!keys?.length) return `${automatic} (${count})`;
  const names = keys.slice(0, 3).map((key) => endpoints.get(key)?.label || key);
  return names.join(", ") + (keys.length > 3 ? ` +${keys.length - 3} more` : "");
}

export function renderPathReport({ current, section, rows, sourceLevels, page, count, pageSize, button }) {
  const { path } = current;
  const endpoints = current.index().endpoints;
  const query = current.query;
  const queryText = querySide(query?.starts, endpoints, "Auto starts", path.startCount) + " → " +
    querySide(query?.ends, endpoints, "Auto ends", path.endCount);
  const status = path.status === "no-path" ? "No path" : path.status === "complete" ? "Complete" : "Partial";
  const notes = [...path.reasons, path.endpointsTruncated ? "Endpoint list truncated" : "", ...(current.notes || [])].filter(Boolean);
  const boundaryReport = pathBoundaryReportLines(path);
  const tabs = [button((path.automaticStarts ? "Auto starts" : "Starts") + ` (${path.startCount})`, "tab-starts", 0),
    button((path.automaticEnds ? "Auto ends" : "Ends") + ` (${path.endCount})`, "tab-ends", 0),
    button("Object levels", "tab-levels", 0), button(`Display boundaries (${current.boundaries.length})`, "tab-boundaries", 0)];
  const reportRows = rows.map((row, i) => {
    const name = row.name && row.name !== row.label ? row.name + " → " + row.label : row.label;
    const visible = current.visible(row.displayId);
    const fromOneStart = sourceLevels && section !== "boundaries";
    const level = fromOneStart ? sourceLevels.values.get(row.id) : row;
    const reachable = fromOneStart ? sourceLevels.values.has(row.id) : row.reachable;
    const remaining = row.distanceUnknown ? "unknown" : row.toTarget ? levelRange(row.toTarget.min, row.toTarget.max) : "unreachable";
    const from = reachable && (!level || level.partial) ? "unknown" : levelRange(level?.min, level?.max);
    const detail = section === "boundaries" ? `<p>${escapeHtml(row.description)}</p>` :
      `<dl class="path-metrics"><div><dt>${escapeHtml(row.distanceLabel)}</dt><dd>${escapeHtml(remaining)}</dd></div>` +
      `<div><dt>From start</dt><dd>${escapeHtml(from)}</dd></div></dl>`;
    const visibility = visible ? "visible" : path.nodeIds.has(row.displayId) ? "outside Focused" : "not in path";
    return `<div class="path-row path-report-row"><div class="path-row-content"><strong class="path-object-name">${escapeHtml(name)}</strong>${detail}` +
      `<div class="path-row-meta">${row.boundary ? `<span class="path-boundary-kind">${escapeHtml(row.boundary)}</span>` : ""}` +
      `${!reachable ? `<span class="path-reachability">${row.reachabilityUnknown ? "unknown connection" : "unreachable"}</span>` : ""}<span class="path-visibility">${visibility}</span></div></div><div class="path-row-actions">${button("Copy", "copy", i)}` +
      `${visible ? button("Locate", "locate", i) : ""}${section === "starts" && row.reachable ? button("From this start", "from", i) : ""}</div></div>`;
  }).join("");
  const empty = section === "boundaries" ? "No display boundaries in this view." : "No objects in this section.";
  return `<div class="path-report-overview"><p class="path-report-summary"><strong class="path-status" data-status="${escapeHtml(path.status)}">${status}</strong>` +
    ` · ${path.nodeIds.size} nodes · ${path.edgeIds.size} wires</p><p class="path-query-summary">Applied query: ${escapeHtml(queryText)}</p>` +
    (notes.length ? `<p class="path-report-notes">${escapeHtml(notes.join(" · "))}</p>` : "") +
    `<details class="path-report-help"><summary>How to read levels</summary><p>Levels count traversed nodes, not time. A range is shortest…longest across the selected endpoints.</p>` +
    `<p>To selected/auto end: remaining levels to the query ends. From start: levels from the query starts, or the start chosen below.</p>` +
    `<p>Netlist follows current-level input-to-output connections. Each instance adds one level, including BUF/INV, registers, black boxes and module instances. Module contents are not expanded. This is structural connectivity, not a proof of Boolean activation or internal logic depth.</p>` +
    `<p>AIG counts AND nodes; inverted edges add no level. Counting begins after the start. Ambiguous directions, multiple drivers or missing connections can make a result partial. Cycles can make distances unknown.</p>` +
    `<p>Unknown means the distance cannot be determined. Unreachable means no connection. Not in path means the query excludes the object. Outside Focused means a path object is outside the visible view.</p></details></div>` +
    (boundaryReport.length ? `<details class="path-logic-boundaries"><summary>${escapeHtml(boundaryReport[0])}</summary>` +
      boundaryReport.slice(1).map((line) => `<p>${escapeHtml(line)}</p>`).join("") + "</details>" : "") +
    `<div class="path-tabs" role="group" aria-label="Path report sections">${tabs.join("")}</div>` +
    (section === "boundaries" ? `<p class="path-query-hint">Display boundaries mark Focused view cuts, not unresolved logic.</p>` : "") +
    (sourceLevels ? `<p class="path-distance-source">From ${escapeHtml(sourceLevels.label)} ${button("All starts", "all", 0)}</p>` : "") +
    `<div class="path-report-list">${reportRows || `<p class="path-report-empty">${empty}</p>`}</div>` +
    `<div class="path-report-footer">${page ? button("Previous", "prev", 0) : ""}` +
    (count > pageSize ? ` <span>Page ${page + 1} of ${Math.ceil(count / pageSize)}</span> ` : "") +
    ((page + 1) * pageSize < count ? button("Next", "next", 0) : "") + button("Export SVG", "export", 0) + "</div>";
}
