// Explicit, page-local opt-in. Session/Golden data never grants editing access.
export function createDebugEditing(search = "") {
  let enabled;
  let generation = 0;
  let pending;
  // Composition precedes DOM binding; read configuration once when first used.
  const isEnabled = () => enabled ??= new URLSearchParams(typeof search === "function" ? search() : search).get("debug") === "1";
  const capture = readMode => {
    const currentGeneration = generation;
    return () => isEnabled() && readMode() === true && generation === currentGeneration;
  };
  const cancelPending = reason => {
    const previous = pending;
    pending = null;
    previous?.abort(reason);
  };
  return Object.freeze({
    get enabled() { return isEnabled(); },
    isActive: mode => isEnabled() && mode === true,
    get signal() { return (pending ??= new AbortController()).signal; },
    cancelPending,
    invalidate() { generation++; cancelPending(); },
    capture,
    guardHandlers(readMode, handlers) {
      const isCurrent = capture(readMode);
      return Object.fromEntries(Object.entries(handlers).map(([name, handler]) => [name,
        (...args) => isCurrent() ? handler(...args) : undefined]));
    },
    requireEnabled() {
      if (!isEnabled()) throw Object.assign(new Error("This operation requires Debug mode (?debug=1)"), { code: "DEBUG_REQUIRED" });
    }
  });
}

export const DISABLED_DEBUG_EDITING = createDebugEditing();
