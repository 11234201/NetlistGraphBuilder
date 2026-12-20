import { createDebouncedPersistence } from "../application/debounced_persistence.js";
import { hasLoadedDesignSource } from "./appState.js";
import { createSessionSnapshot } from "./sessionState.js";
import { markSessionUnsaved, saveSessionStateResult } from "../persistence/session_storage.js";
import { errorMessage, readErrorField } from "../foundation/log_details.js";
import { writeProcessLogSafely } from "./processLog.js";

// Saving a snapshot never changes the operation timeline or command metadata.
export function createSessionPersistenceController({ state, services, canPersist, readComparePath = () => null,
  readSingleSelection, readSessionHints, showSaveNotice }) {
  let marked, quotaScope;
  const scope = () => JSON.stringify([state.document?.documentId, state.document?.sourceRevision]);
  function getSessionSnapshot() {
    if (!hasLoadedDesignSource(state)) return null;
    return createSessionSnapshot(state, readComparePath(), readSingleSelection?.(), readSessionHints?.());
  }
  function persistSession() {
    if (hasLoadedDesignSource(state) && (!quotaScope || quotaScope !== scope())) persistence.request();
  }
  function retry() {
    quotaScope = null;
    persistSession();
  }
  function notify(failure) {
    try { showSaveNotice?.(failure, retry); }
    catch { /* Keep the storage result and original diagnostic authoritative. */ }
  }
  function showFailure(result) {
    marked = result.marked;
    notify({ name: state.currentSourceLabel || state.currentModule?.name, marked });
  }
  const persistence = createDebouncedPersistence({
    readSnapshot() {
      try { return getSessionSnapshot(); }
      catch (error) {
        showFailure(markSessionUnsaved(error, state.currentSourceLabel));
        throw error;
      }
    },
    save(snapshot) {
      if (!snapshot) return { ok: true };
      const result = saveSessionStateResult(snapshot);
      quotaScope = !result.ok && state.document?.sourceRevision != null &&
        readErrorField(result.error, "name") === "QuotaExceededError" ? scope() : null;
      if (!result.ok) showFailure(result);
      return result;
    },
    canFlush: canPersist,
    // New imports reuse document:primary, even for same-name replacements.
    readFailureScope: scope,
    onRecovered() {
      notify(null);
      writeProcessLogSafely(services.logProcess, "info", "persistence", "Session saving recovered", {
        operation: "save-session", moduleName: state.currentModule?.name,
        documentId: state.document?.documentId, documentRevision: state.document?.sourceRevision
      });
    },
    onFailure: (error) => {
      writeProcessLogSafely(services.logProcess, "error", "persistence", `Session could not be saved: ${errorMessage(error)}`, {
        error, operation: "save-session", code: "session.save-failed", fileCount: state.sourceFiles?.length,
        moduleName: state.currentModule?.name, documentId: state.document?.documentId,
        documentRevision: state.document?.sourceRevision, marked
      });
      services.setStatus("Session save failed. Keep this tab open.");
    }
  });
  return Object.freeze({ persistSession, getSessionSnapshot });
}

export const sessionPersistencePorts = Object.freeze({
  state: ["currentSource", "currentSourceLabel", "sourceFiles", "sourceIdentity", "document", "currentModule", "occurrenceContext", "compare",
    "showPath", "viewMode", "coneRootNodeId", "focusedRootNodeIds", "focusedRootRefs", "activeFocusedRootNodeId", "coneDepth",
    "faninDepth", "fanoutDepth", "transform", "viewportFrame", "showAliases", "layoutProviderId", "layoutFallbackFromProviderId",
    "layoutPolicy", "presentationPolicy", "useFanoutHubs", "graphOverrides", "timing", "timingDisplayPolicy", "searchQuery"],
  elements: [],
  services: ["logProcess", "setStatus"]
});
