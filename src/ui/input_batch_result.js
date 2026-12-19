// No File, source text or exception is kept in the receipt. Unvisited inputs
// were skipped by a preflight failure, unless the request was interrupted.
export function finishInputBatch(files, superseded, cancelled) {
  const counts = { committed: 0, failed: 0, skipped: 0, cancelled: 0 };
  for (const file of files) {
    file.status ??= superseded || cancelled ? "cancelled" : "skipped";
    counts[file.status]++;
  }
  return { files, counts, partial: counts.committed !== files.length, superseded };
}

export function showInputBatchResult({ files, counts }, { status, previousStatus, reason, setStatus, revealFailures }) {
  const { committed, failed, skipped, cancelled } = counts;
  const parts = [`Imported ${committed}/${files.length}`];
  if (failed) parts.push(`${failed} failed`);
  if (skipped) parts.push(`${skipped} skipped`);
  if (cancelled) parts.push(`${cancelled} cancelled`);
  const lastMessage = status?.textContent;
  const failures = files.filter(file => file.status === "failed");
  const sequences = failures.map(file => file.logSequence).filter(Number.isInteger);
  const details = [];
  if (failures.length) details.push(failures[0].name);
  if (reason) details.push(reason);
  else if (!cancelled && lastMessage && lastMessage !== previousStatus) details.push(lastMessage);
  const suffix = details.length ? " · " + details.join(" · ") : "";
  const canReveal = sequences.length && revealFailures && status?.ownerDocument;
  if (!canReveal) {
    setStatus(parts.join(" · ") + suffix);
    return;
  }
  setStatus(parts.join(" · "));
  const button = status.ownerDocument.createElement("button");
  button.type = "button";
  button.textContent = "Show errors";
  button.setAttribute("aria-controls", "processLogDrawer");
  button.addEventListener("click", () => revealFailures(sequences));
  status.append(" · ", button, suffix);
}
