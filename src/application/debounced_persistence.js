// Storage scheduling is independent of history transactions and UI messaging.
// readSnapshot runs at flush time so a burst saves the latest committed view.
export function createDebouncedPersistence({
  readSnapshot, save, onFailure = () => {}, onRecovered = () => {},
  readFailureScope = () => null,
  delayMs = 150, schedule = setTimeout, cancel = clearTimeout, canFlush = () => true
}) {
  let timer = null;
  let lastFailure = null;

  function flushWhenIdle() {
    timer = null;
    // A previous gesture's delayed save can otherwise fire during the next
    // gesture. Defer both snapshot construction and storage until it is idle.
    if (!canFlush()) { timer = schedule(flushWhenIdle, delayMs); return; }
    flush();
  }

  function flush() {
    if (timer !== null) cancel(timer);
    timer = null;
    let result;
    try { result = save(readSnapshot()); }
    catch (error) { result = { ok: false, error }; }
    if (result.ok) {
      const recovered = lastFailure !== null;
      lastFailure = null;
      if (recovered) onRecovered();
    } else {
      let scope;
      try { scope = readFailureScope(); }
      catch { /* Missing diagnostic context must not mask the save error. */ }
      if (lastFailure && lastFailure.scope === scope) return result;
      lastFailure = { scope };
      onFailure(result.error);
    }
    return result;
  }

  return Object.freeze({
    request() {
      if (timer !== null) cancel(timer);
      timer = schedule(flushWhenIdle, delayMs);
    },
    flush,
    cancel() {
      if (timer !== null) cancel(timer);
      timer = null;
    }
  });
}
