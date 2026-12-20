import { restoreWorkbenchStorage } from "./workbench_storage.js";
import { createBrowserElkFactory } from "../platform/elk_runtime.js";
import { getLayoutProvider } from "../layout/layoutProvider.js";
import { ELK_LAYOUT_PROVIDER_ID } from "../layout/elkLayoutProvider.js";
import { choosePreviousSession } from "../ui/session_save_notice.js";
import { writeProcessLogSafely } from "./processLog.js";

// Compose stored preferences and the active document's startup in one place.
export function initializeWorkbench({ windowTarget, logProcess, setCellConfig, getSessionSnapshot,
  applySessionPreferences, renderLayoutProviderOptions, initializeDomain, initializeApplication, updateCalibrationControls }) {
  if (windowTarget?.document) getLayoutProvider(ELK_LAYOUT_PROVIDER_ID).elkFactory = createBrowserElkFactory(windowTarget);
  let previous;
  const restoredSession = restoreWorkbenchStorage({ windowTarget, logProcess, setCellConfig, getSessionSnapshot,
    onPreviousSession: (snapshot, unsavedName, unreadable) => { previous = { snapshot, unsavedName, unreadable }; } });
  applySessionPreferences(restoredSession);
  renderLayoutProviderOptions();
  const ready = initializeDomain(async () => {
    const params = new URLSearchParams(windowTarget.location?.search);
    if (!previous || params.get("startup") === "1" || params.get("provider") === "1") return initializeApplication(restoredSession);
    const { snapshot, unsavedName, unreadable } = previous;
    const previousName = snapshot ? snapshot.sourceLabel || snapshot.moduleName || "Netlist" : null;
    const context = { operation: "session.restore", fileName: previousName || unsavedName,
      moduleName: snapshot?.moduleName, documentId: snapshot?.documentId };
    const message = snapshot ? "Previous session requires explicit recovery" : "No saved copy. Reopen the original file.";
    if (!unreadable) writeProcessLogSafely(logProcess, "warning", "persistence", message, {
      ...context, code: snapshot ? "session.previous-copy" : "session.no-saved-copy", recovery: "automatic-restore-blocked"
    });
    try {
      if (!await choosePreviousSession(windowTarget.document, unsavedName, previousName, unreadable) || !snapshot) return;
    } catch (error) {
      writeProcessLogSafely(logProcess, "error", "persistence", "Could not offer session recovery", {
        ...context, error, code: "session.recovery-dialog-failed", recovery: "kept-empty-workspace"
      });
      return;
    }
    applySessionPreferences(snapshot);
    renderLayoutProviderOptions();
    return initializeApplication(snapshot);
  });
  updateCalibrationControls();
  return Promise.resolve(ready);
}
