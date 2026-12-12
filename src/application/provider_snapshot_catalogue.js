// History stores snapshot scopes, never catalogue pages or provider cursors.
// Bound automatic navigation even if a provider returns endless fresh cursors.
const maximumHistoryPages = 128;
const unavailable = (message, code = "history.snapshot-unavailable") => Object.assign(new Error(message), { code });

export async function resolveSnapshotCatalogue({ designId, from, to, readPage, signal, isCurrent }) {
  const checkCurrent = () => {
    if (signal?.aborted || !isCurrent()) {
      throw Object.assign(new Error("Snapshot lookup cancelled"), { name: "AbortError", code: "CANCELLED" });
    }
  };
  checkCurrent();
  if (from.designId !== designId || to.designId !== designId) {
    throw unavailable("Historical snapshots belong to another design");
  }
  const wanted = new Set([from.sourceRevision, to.sourceRevision]);
  const revisions = [], cursors = new Set();
  let cursor = null, generation;
  for (let count = 0; count < maximumHistoryPages; count++) {
    const page = await readPage(cursor);
    checkCurrent();
    if (count && page.currentRevision !== generation) {
      throw unavailable("Snapshot catalogue changed during lookup", "history.snapshot-catalogue-changed");
    }
    generation = page.currentRevision;
    for (const row of page.revisions) {
      if (row.info.designId === designId && wanted.delete(row.info.sourceRevision)) revisions.push(row);
    }
    if (!wanted.size) return { revisions, currentRevision: generation };
    if (!page.truncated) throw unavailable("A requested historical revision is no longer retained");
    cursor = page.nextCursor;
    if (!cursor || cursors.has(cursor)) {
      throw unavailable("Snapshot catalogue cursor did not advance", "history.snapshot-catalogue-cycle");
    }
    cursors.add(cursor);
  }
  throw unavailable("Historical revision lookup reached its page limit", "history.snapshot-catalogue-limit");
}
