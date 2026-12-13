import { errorMessage } from "../foundation/log_details.js";

// Observe committed sessions, never DOM hover or pointer previews. The caller
// owns page identity and the authenticated transport.
export function createRemoteSelectionEvents({ subscribe, context, publish, logProcess, readSelectionSource,
  windowTarget: clock = globalThis }) {
  let enabled = false, disposed = false, timer = null, pending = null, failedScope = null;
  let inFlight = false, ready = false;
  const latest = new Map();
  const clear = () => { if (timer !== null) clock.clearTimeout(timer); timer = null; pending = null; ready = false; };
  const signature = session => JSON.stringify([session?.documentId, session?.unitId, session?.selectedObjectRef || null]);
  const sourceKey = scope => JSON.stringify([scope.documentId, scope.sourceRevision, scope.providerScope, scope.occurrence]);
  const scopeKey = scope => JSON.stringify([scope.documentId, scope.sourceRevision, scope.documentVersion, scope.activeSide,
    scope.sessionId, scope.moduleName, scope.occurrence, scope.pair, scope.providerScope]);
  function report(error, scope, code, expectedKey = scopeKey(scope)) {
    if (!enabled || disposed || error?.name === "AbortError" || error?.code === "CANCELLED") return;
    try { if (scope.documentId && scopeKey(context()) !== expectedKey) return; }
    catch { /* A failing context query must not mask its original exception. */ }
    if (failedScope?.key === expectedKey && failedScope.code === code) return;
    failedScope = { key: expectedKey, code };
    try { logProcess?.("warning", "navigation", errorMessage(error), {
      operation: "workbench.events", code,
      documentId: scope.documentId, documentRevision: scope.sourceRevision, page: scope.page, side: scope.activeSide, error
    }); } catch { /* Diagnostics cannot interrupt selection. */ }
  }
  async function flush() {
    timer = null;
    ready = true;
    if (inFlight) return;
    inFlight = true;
    try {
      while (enabled && !disposed && ready && pending) {
        const item = pending; pending = null; ready = false;
        try {
          if (scopeKey(context()) !== item.key) continue;
          await publish(item.event);
          if (latest.get(item.sessionId) === item.session && failedScope?.key === item.key) failedScope = null;
        } catch (error) {
          if (latest.get(item.sessionId) === item.session) report(error, item.scope, "events.disconnected", item.key);
        }
      }
    } finally { inFlight = false; }
  }
  const unsubscribe = subscribe?.((next, previous) => {
    if (!next) {
      latest.delete(previous?.sessionId);
      if (pending?.sessionId === previous?.sessionId) clear();
      return;
    }
    if (!enabled || disposed || signature(next) === signature(previous)) return;
    // Measure the quiet period from the commit. Source resolution and the
    // synchronous UI projection can take a frame on large Canvas views.
    const committed = clock.performance?.now();
    // Supersede this session even if resolving the new source fails. A hidden
    // session must not cancel the active side's pending publication.
    if (pending?.sessionId === next.sessionId) clear();
    latest.set(next.sessionId, next);
    const sourceSide = next.sessionId === "compare:left" ? "left" : next.sessionId === "compare:right" ? "right" : null;
    let origin, committedSource, reference, sourceFailure;
    try {
      origin = context(sourceSide);
      committedSource = sourceKey(origin);
      reference = readSelectionSource?.(next);
    } catch (error) { sourceFailure = { error }; }
    // Legacy bridges finish projecting the same synchronous commit before the
    // active view is queried. No work occurs in a pointer/wheel handler.
    Promise.resolve().then(() => {
      if (!enabled || disposed || latest.get(next.sessionId) !== next) return;
      const scope = context();
      // Capture the source synchronously with the session notification. A
      // later legacy projection may finish selection state, but may never
      // relabel an old selection with a different root/snapshot identity.
      if (committedSource && sourceKey(scope) !== committedSource) return;
      if (next.documentId !== scope.documentId) return;
      const side = next.sessionId === "compare:left" ? "A" : next.sessionId === "compare:right" ? "B" : null;
      if (scope.mode === "Compare" ? !side || side !== scope.activeSide : Boolean(side)) return;
      if (scope.mode === "AIG" ? next.domainId !== "aig" : next.domainId !== "netlist") return;
      if (scope.sessionId && scope.sessionId !== next.sessionId) return;
      const unitId = scope.mode === "AIG" ? scope.unitId :
        scope.mode === "Compare" ? scope.pair?.[side === "A" ? 0 : 1] : scope.moduleName;
      if (unitId && next.unitId !== unitId) return;
      if (sourceFailure) {
        report(sourceFailure.error, scope, "events.selection-source-failed");
        return;
      }
      clear();
      pending = { scope, key: scopeKey(scope), session: next, sessionId: next.sessionId, event: { topic: "selection",
        side, documentRevision: scope.sourceRevision, objectRef: next.selectedObjectRef || null,
        occurrencePath: next.selectedObjectRef?.occurrencePath || scope.providerScope?.occurrencePath || next.occurrencePath || [],
        ...(scope.providerScope && { sourceScope: { ...scope.providerScope, documentId: scope.documentId,
          moduleName: next.selectedObjectRef?.unitId || scope.providerScope.moduleName,
          occurrencePath: [...(next.selectedObjectRef?.occurrencePath || scope.providerScope.occurrencePath)],
          ...(readSelectionSource && next.selectedObjectRef ? { reference: reference || null } : {}) } }) } };
      const elapsed = committed === undefined ? 0 : clock.performance.now() - committed;
      timer = clock.setTimeout(() => { void flush(); }, Math.max(0, Math.ceil(80 - elapsed)));
    }).catch(error => {
      if (latest.get(next.sessionId) === next) {
        report(sourceFailure ? sourceFailure.error : error, origin || { documentId: next.documentId }, "events.selection-source-failed");
      }
    });
  });
  return Object.freeze({
    setSubscribed(value) {
      enabled = value === true;
      if (!enabled) { clear(); latest.clear(); failedScope = null; }
    },
    dispose() { disposed = true; enabled = false; clear(); latest.clear(); unsubscribe?.(); }
  });
}
