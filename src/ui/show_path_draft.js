import { escapeHtml } from "./html.js";
import { pathReferenceSummary } from "../contracts/show_path.js";

export function renderTimingPaths(paths, unit, open) {
  const rows = paths.map((path, i) => {
    const ends = path.ends || [];
    const destination = ends.length ? "→ " + ends[0] + (ends.length > 1 ? " +" + (ends.length - 1) : "") : "Auto ends";
    const text = [...new Set([path.label, path.id, path.rootModuleName, destination,
      Number.isFinite(path.slack) && ["Slack", path.slack, unit].filter(v => v != null).join(" "), path.fileName]
      .filter(Boolean))].join(" · ");
    const description = escapeHtml(text);
    return `<div class="path-row"><span>${description}</span><button type="button" data-path-action="timing-path" data-index="${i}" aria-label="Open path schematic · ${description}">Open path schematic</button></div>`;
  });
  return `<details${open ? " open" : ""}><summary>STA critical paths</summary>${rows.join("")}</details>`;
}

export function formatToolbarSummary(state) {
  const side = state?.side ? (state.side === "left" ? "A · " : "B · ") : "";
  const q = state?.query;
  const counts = q ? `${q.starts.length ? q.starts.length + " start(s)" : "auto starts"} → ${q.ends.length ? q.ends.length + " end(s)" : "auto ends"}` : "";
  return counts ? `Show Path · ${side}${counts}` : "Show Path";
}

export function formatPathDraft(draft, labelFor, endpointId) {
  const sections = draft?.through?.length ? ["starts", "through", "ends"] : ["starts", "ends"];
  return sections.map((side) => {
    const keys = draft?.[side] || [];
    const rows = keys.map((key, i) => {
      const id = endpointId?.(key);
      const label = labelFor(key) + (id ? " · " + id : "");
      return `<div class="path-row"><span>${escapeHtml(label)}</span><button type="button" data-path-action="remove-${side}" data-index="${i}" aria-label="Remove ${escapeHtml(label)}">×</button></div>`;
    });
    const automatic = side === "starts"
      ? draft?.ends.length ? "Automatic starts: trace back from the ends." : "Automatic starts: choose an end to trace back."
      : draft?.starts.length ? "Automatic ends: trace forward from the starts." : "Automatic ends: choose a start to trace forward.";
    const summary = endpointId && pathReferenceSummary(keys.map(endpointId));
    return `<section><h4>${{ starts: "Starts", through: "Through", ends: "Ends" }[side]} (${keys.length})</h4>` +
      (summary ? `<p class="path-query-hint">${escapeHtml(summary)}</p>` : "") + `${rows.join("") ||
      `<p class="path-query-hint">${draft?.through?.length ? "Ordered paths require both a start and an end." : automatic}</p>`}</section>`;
  }).join("");
}
