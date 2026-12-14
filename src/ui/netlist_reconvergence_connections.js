import { escapeHtml as h } from "./html.js";

const heading = "<h4>Connections between endpoints</h4>";
const statusLine = text => `${heading}<p role="status">${h(text)}</p>`;

export function renderReconvergenceConnections({ scope, result, state, expanded, renderPage, retry }) {
  const { detailStatus: status, detail, detailError } = state;
  if (status === "error") return statusLine("error · " + (detailError || "Connections unavailable.")) + retry;
  if (status !== "complete" && status !== "partial") return statusLine(status);

  // Detail IDs are already unique and ordered. Compare analysis IDs, since
  // separate pins can share a wire name or a physical route.
  const witnesses = new Set();
  for (const path of result.paths) {
    for (const id of path.edgeIds) if (scope.displayEdges.has(id)) witnesses.add(id);
  }
  const ids = expanded ? [] : null;
  let count = 0, additional = 0;
  for (const id of detail.edgeIds) {
    if (!scope.displayEdges.has(id)) continue;
    count++;
    if (!witnesses.has(id)) additional++;
    ids?.push(id);
  }

  const partial = status === "partial" || state.status === "partial";
  const found = partial ? " found" : "";
  const summary = [status, count + (count === 1 ? " edge" : " edges") + found];
  if (!partial || additional) summary.push(additional + " additional" + found);
  if (state.status === "partial" && status === "complete") summary.push("partial analysis");
  if (detail.reasons?.length) summary.push(detail.reasons.join(", "));
  const line = statusLine(summary.join(" · "));
  if (!count) return line;
  const toggle = `<button class="mini-button" type="button" data-recon-action="toggle-union" aria-expanded="${!!expanded}">${expanded ? "Hide" : "Show"} all connections</button>`;
  return line + toggle + (expanded ? renderPage(ids) : "");
}
