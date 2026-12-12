import { errorMessage } from "../foundation/log_details.js";

export function createLibertyController({ elements, read, importText, clear, cancel, refresh, setStatus, logProcess }) {
  let generation = 0;
  function reportFailure(error, phase, message, fileName, options = {}) {
    if (error?.name !== "AbortError") {
      try { logProcess?.("error", phase, message, { ...options.diagnosticContext, error, fileName, operation: "liberty",
        code: error?.code || (phase === "import" ? "liberty.import-failed" : "liberty.refresh-failed"), requestId: options.requestId,
        result: phase === "import" ? "previous-library-retained" : read() ? "library-committed" : "library-unloaded" }, { onlyIfUnreported: true }); }
      catch { /* A log sink must not mask the original import failure. */ }
    }
    setStatus(message);
  }
  function render(busy = false) {
    const library = read();
    elements.cancelButton.disabled = !busy;
    elements.clearButton.disabled = !library && !busy;
    elements.summary.textContent = busy ? "Reading Liberty…" : library
      ? `${library.sourceName} · ${library.cellCount} cells · ${library.diagnostics.length} warnings`
      : "No library loaded. Naming rules remain available.";
    elements.diagnostics.textContent = library?.diagnostics.slice(0, 20)
      .map((item) => `${item.sourceName}:${item.span.start.line}: ${item.message}`).join("\n") || "";
  }
  async function load(text, options = {}) {
    const request = ++generation;
    const isCurrent = () => request === generation && !options.signal?.aborted;
    render(true);
    try {
      const library = await importText(text, { ...options, name: options.label || options.name || "library.lib" });
      if (!isCurrent()) return;
      render();
      try { logProcess?.("info", "import", `Loaded Liberty ${library.sourceName}`, { cells: library.cellCount, diagnostics: library.diagnostics.length }); }
      catch { /* Logging cannot turn a committed library into an import failure. */ }
      try { await refresh(options.signal); }
      catch (error) {
        if (isCurrent()) reportFailure(error, "render", `Liberty ${library.sourceName} loaded; view refresh ${error?.name === "AbortError" ? "cancelled" : "failed: " + errorMessage(error)}`, library.sourceName, options);
        return "liberty";
      }
      if (isCurrent()) setStatus(`Loaded Liberty ${library.sourceName}: ${library.cellCount} cells`);
      return "liberty";
    } catch (error) {
      if (isCurrent()) reportFailure(error, "import", error?.name === "AbortError" ? "Liberty import cancelled" : `Liberty import failed: ${errorMessage(error)}`, options.label || options.name || "library.lib", options);
      throw error;
    } finally { if (request === generation) render(); }
  }
  function cancelLoad() {
    const busy = !elements.cancelButton.disabled;
    generation += 1; cancel(); render(); setStatus("Liberty import cancelled");
    return {cancelled:busy};
  }
  async function unload(strict = false) {
    const request = ++generation;
    clear(); render();
    try { await refresh(); if (request === generation) setStatus("Liberty unloaded; naming rules restored"); }
    catch (error) {
      if (strict) throw error;
      if (request === generation) reportFailure(error, "render", `Liberty unload refresh failed: ${errorMessage(error)}`);
    }
    return status();
  }
  function status() {
    const library = read();
    return {loaded:Boolean(library), busy:!elements.cancelButton.disabled, source:library?.sourceName || null,
      cellCount:library?.cellCount || 0, diagnostics:(library?.diagnostics || []).slice(0,100)};
  }
  elements.cancelButton.addEventListener("click", cancelLoad);
  elements.clearButton.addEventListener("click", () => unload());
  render();
  return Object.freeze({load, status, cancel:cancelLoad, unload:() => unload(true)});
}
