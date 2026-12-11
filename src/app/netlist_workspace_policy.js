import { normalizeLayoutPolicy, normalizeLegacyNetlistLayoutPolicy } from "../layout/layoutPolicy.js";

export function resolveImportedWorkspacePolicy(current, { archiveRestore = false, canAppend = false, storedPolicy } = {}) {
  if (canAppend) return normalizeLayoutPolicy(current);
  if (archiveRestore) return normalizeLegacyNetlistLayoutPolicy(storedPolicy);
  const normalized = normalizeLayoutPolicy(current);
  return { ...normalized, spacing: { ...normalized.spacing, topPadding: 0 } };
}

export function assertCurrentImport(signal) {
  if (signal?.aborted) throw Object.assign(new Error("Design import was cancelled"), { name: "AbortError" });
}
