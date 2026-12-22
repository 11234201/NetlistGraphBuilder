import { errorMessage, readErrorField } from "../foundation/log_details.js";
import { writeProcessLogSafely } from "./processLog.js";
import { sampleNetlist } from "./sampleNetlist.js";
import { restoreServerSources } from "./remote_connection.js";

export async function initializeNetlist(session, { request, loadDesign, createStartupHandlers,
  fetchStartupManifest, executeStartupManifest,
  chooseSessionModule, restoreComparePair, restoreComparePath, readFingerprint, hasModule, logProcess, setStatus }) {
  const { signal } = request;
  const openSample = () => loadDesign(sampleNetlist, "built-in sample", null, { signal });
  let restoring = false, openingSample = false, missingModule = false;
  async function recoverModule(names) {
    missingModule = true;
    try {
      const name = await chooseSessionModule?.({ names, missing: session.moduleName, signal });
      if (!request.isCurrent()) return;
      if (names.includes(name)) return name;
    } catch (error) {
      if (!request.isCurrent()) return;
      writeProcessLogSafely(logProcess, "error", "persistence", "Could not offer module recovery", {
        operation: "session.restore", code: "session.recovery-dialog-failed", error,
        moduleName: session.moduleName, recovery: "retained-saved-session"
      });
    }
    setStatus("Saved source retained. Reload to choose a module or open a new design.");
  }
  try {
    const search = globalThis.location?.search || "";
    const manifest = await fetchStartupManifest(search, undefined, { signal });
    if (!request.isCurrent()) return;
    if (manifest) {
      writeProcessLogSafely(logProcess, "info", "launcher", "Applying EDA startup manifest");
      await executeStartupManifest(manifest, createStartupHandlers(signal), { signal });
      return;
    }
    if (!session) {
      // A paired import follows startup. Never present synthetic timing first.
      if (new URLSearchParams(search).get("provider") === "1") return;
      openingSample = true;
      await openSample();
      return;
    }
    restoring = true;
    if (session.sourceFiles?.some?.(file => file?.serverRef)) {
      try {
        session = await restoreServerSources(session, request);
        if (!request.isCurrent()) return;
      } catch (error) {
        if (!request.isCurrent() || signal?.aborted) return;
        writeProcessLogSafely(logProcess, "error", "persistence", "Saved server file could not be restored", {
          operation:"session.restore-files", error, code:readErrorField(error, "code") || "session.restore-failed",
          fileCount:session.sourceFiles.length, documentId:session.documentId, recovery:"retained-saved-session"
        });
        setStatus("Saved server files are unavailable or changed. Saved session retained. Reselect the files.");
        return;
      }
    }
    const first = session.sourceFiles?.find?.(file => typeof file?.text === "string");
    await loadDesign(first?.text ?? session.source ?? "", first?.name || session.sourceLabel || "saved netlist",
      session, { signal, archiveRestore: true, recoverModule });
    if (missingModule || !request.isCurrent()) return;
    restoring = false;
    if (session.comparePair && !session.comparePathView) restoreComparePair?.(session);
    if (session.comparePathView && !session.pathSourceUnverified && session.sourceIdentity?.fingerprint === readFingerprint()) {
      await restoreComparePath?.(session.comparePathView);
    }
  } catch (error) {
    if (!request.isCurrent() || readErrorField(error, "name") === "AbortError") return;
    if (restoring) {
      // The import/render owner records the original failure. Staying empty
      // also keeps debounced and beforeunload saves away from the good copy.
      setStatus("Could not restore the saved design. Saved source retained. Open a design to continue.");
      return;
    }
    writeProcessLogSafely(logProcess, "error", "launcher", `Startup failed: ${errorMessage(error)}`, {
      operation: "startup.apply", code: "startup.failed", error
    }, { onlyIfUnreported: true });
    if (readErrorField(error, "code") === "ACCESS_DENIED") {
      setStatus("Startup files unavailable. Reopen the launch link or reselect the files.");
      return;
    }
    if (!hasModule() && !openingSample && !session) {
      try { await openSample(); }
      catch (fallbackError) {
        if (!request.isCurrent() || readErrorField(fallbackError, "name") === "AbortError") return;
        throw fallbackError;
      }
    }
  } finally { request.finish?.(); }
}
