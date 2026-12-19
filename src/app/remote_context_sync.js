import { errorMessage } from "../foundation/log_details.js";

// Session notifications precede legacy projection. Read the committed scope at
// the trailing edge, ignoring viewport/selection commits within the same view.
export function createRemoteContextSync({ subscribe, context, publish, logProcess, clock = globalThis }) {
  let timer, disposed = false, sending = false, dirty = false, failed = false;
  let lastVersion = context().documentVersion, immediate = false;
  function schedule(delay) {
    if (disposed) return;
    if (timer !== undefined && immediate && !failed) return;
    if (timer !== undefined) clock.clearTimeout(timer);
    immediate = delay === 0;
    timer = clock.setTimeout(flush, delay);
  }
  async function flush() {
    timer = undefined;
    immediate = false;
    if (disposed) return;
    if (sending) { dirty = true; return; }
    sending = true;
    let scope;
    try {
      scope = context();
      if (scope.documentVersion === lastVersion) return;
      await publish(scope);
      lastVersion = scope.documentVersion;
      failed = false;
    } catch (error) {
      if (disposed || error?.name === "AbortError") return;
      if (!failed) {
        try {
          logProcess("warning", "launcher", errorMessage(error), {
            operation: "workbench.context", code: error?.code || "context.disconnected",
            page: scope?.page, documentId: scope?.documentId, documentVersion: scope?.documentVersion,
            documentRevision: scope?.sourceRevision, moduleName: scope?.moduleName, error
          });
        } catch { /* The next publication must still run. */ }
      }
      failed = true;
      schedule(1500);
    } finally {
      sending = false;
      if (dirty) { dirty = false; schedule(failed ? 1500 : 0); }
    }
  }
  const unsubscribe = subscribe?.((next, prev) => {
    if (next && prev && next.documentId === prev.documentId && next.unitId === prev.unitId &&
        next.computationRevision === prev.computationRevision && next.viewMode === prev.viewMode &&
        next.selectedObjectRef === prev.selectedObjectRef) return;
    // A real view commit may be followed immediately by a scoped Shell
    // command. Publish on the next task, after the legacy projection settles.
    // Selection-only changes keep their existing debounce and cannot move
    // a pending scope publication behind a sequence of clicks.
    const changed = next && (!prev || next.documentId !== prev.documentId || next.unitId !== prev.unitId ||
      next.computationRevision !== prev.computationRevision || next.viewMode !== prev.viewMode);
    if (!failed || timer === undefined) schedule(failed ? 1500 : changed ? 0 : 50);
  });
  return { dispose() {
    disposed = true;
    if (timer !== undefined) clock.clearTimeout(timer);
    unsubscribe?.();
  } };
}
