import { aigFileIdentity, aigSourceRecord, hasServerAig, sameAigIdentity } from "./aig_source.js";
import { errorMessage } from "../foundation/log_details.js";
import { defaultAigNormalizationVersion, isAigNormalizationVersion } from "../contracts/aig_identity.js";

const STORAGE_KEY = "ngb.domain-workspace.v1";

export function encodeDomainWorkspace({ domainId, source, viewport, selectedId, presentationPolicy, panels, focus, graphId,
  normalizationVersion = defaultAigNormalizationVersion(source?.format ?? source?.parsed?.format) }) {
  if (!domainId || !source) throw new Error("Workspace source is required");
  const record = aigSourceRecord({ ...source, name: source.name || "input" });
  const remote = hasServerAig(record);
  return JSON.stringify({ kind: "domain-workspace", version: remote ? 3 : focus?.showPath ? 2 : 1, normalizationVersion,
    ...(remote || focus?.showPath ? { sourceIdentity: aigFileIdentity(record) } : {}),
    ...(remote && { levelIdentity: record.levelFile ? aigFileIdentity(record.levelFile) : null }),
    domainId, ...(graphId ? { graphId } : {}), source: record,
    viewport, selectedId: selectedId || null, presentationPolicy, panels, focus });
}

export function decodeDomainWorkspace(text) {
  if (!text) return null;
  const value = JSON.parse(text);
  if (value?.kind !== "domain-workspace" || ![1, 2, 3].includes(value.version) || !isAigNormalizationVersion(value.normalizationVersion) ||
      typeof value.domainId !== "string" || !value.source) {
    throw new Error("Unsupported domain workspace archive");
  }
  value.source = aigSourceRecord(value.source, value.version === 3);
  if (value.version === 3) {
    const { levelFile } = value.source;
    if (!sameAigIdentity(value.sourceIdentity, aigFileIdentity(value.source)) ||
        (levelFile ? !sameAigIdentity(value.levelIdentity, aigFileIdentity(levelFile)) : value.levelIdentity !== null))
      throw new Error("Saved AIG source or Level identity changed");
  } else if (value.focus?.showPath && (value.version !== 2 || value.sourceIdentity?.fingerprint !== aigFileIdentity(value.source).fingerprint)) {
    const focus = value.focus.deferWholeLayout === true || value.focus.viewMode === "search-first" ? { viewMode: "search-first" } : null;
    return { ...value, focus, selectedId: null, pathSourceMismatch: true };
  }
  return value;
}

export function createDomainWorkspaceStorage(storage) {
  const readStorage = typeof storage === "function" ? storage : () => storage;
  return Object.freeze({
    load: () => decodeDomainWorkspace(readStorage().getItem(STORAGE_KEY)),
    save(value) {
      const target = readStorage();
      try { target.setItem(STORAGE_KEY, encodeDomainWorkspace(value)); }
      catch (error) {
        // A failed replacement must not restore the previous document on reload.
        try { target.removeItem(STORAGE_KEY); }
        catch (cleanupError) {
          throw new AggregateError([error, cleanupError],
            `Workspace save failed: ${errorMessage(error)}; previous archive cleanup failed: ${errorMessage(cleanupError)}`, { cause: error });
        }
        throw error;
      }
    },
    clear: () => readStorage().removeItem(STORAGE_KEY)
  });
}
