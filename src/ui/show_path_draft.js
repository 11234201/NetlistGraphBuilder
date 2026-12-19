import { escapeHtml } from "./html.js";

export function formatToolbarSummary(state) {
  const side = state?.side ? (state.side === "left" ? "A · " : "B · ") : "";
  const q = state?.query;
  const counts = q ? `${q.starts.length ? q.starts.length + " start(s)" : "auto starts"} → ${q.ends.length ? q.ends.length + " end(s)" : "auto ends"}` : "";
  return counts ? `Show Path · ${side}${counts}` : "Show Path";
}

export function formatPathDraft(draft, labelFor) {
  const sections = draft?.through?.length ? ["starts", "through", "ends"] : ["starts", "ends"];
  return sections.map((side) => {
    const keys = draft?.[side] || [];
    const rows = keys.map((key, i) => {
      const label = labelFor(key);
      return `<div class="path-row"><span>${escapeHtml(label)}</span><button type="button" data-path-action="remove-${side}" data-index="${i}" aria-label="Remove ${escapeHtml(label)}">×</button></div>`;
    });
    const automatic = side === "starts"
      ? draft?.ends.length ? "Automatic starts: trace back from the ends." : "Automatic starts: choose an end to trace back."
      : draft?.starts.length ? "Automatic ends: trace forward from the starts." : "Automatic ends: choose a start to trace forward.";
    return `<section><h4>${{ starts: "Starts", through: "Through", ends: "Ends" }[side]} (${keys.length})</h4>${rows.join("") ||
      `<p class="path-query-hint">${draft?.through?.length ? "Ordered paths require both a start and an end." : automatic}</p>`}</section>`;
  }).join("");
}
