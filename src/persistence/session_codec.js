import { createDesignSourceIdentity, createSourceIdentity, designSourceRef, legacyDesignSourcePayload, normalizeSourceIdentity }
  from "./source_identity.js";
import { isObjectRef } from "../contracts/object_ref.js";

export const SESSION_CODEC_VERSION = 2;
export const FILE_SESSION_VERSION = 3;

// Keep the existing single local text format. A file list gets its own
// version and storage generation, even if its only item is on the server.
export function sessionVersion(snapshot) {
  return snapshot?.sourceFiles?.length ? FILE_SESSION_VERSION : SESSION_CODEC_VERSION;
}

export function encodeSessionSnapshot(snapshot, version = sessionVersion(snapshot)) {
  if (!snapshot || typeof snapshot !== "object") throw new Error("Session snapshot is required");
  if (snapshot.sourceFiles?.length) {
    const sourceFiles = Array.from(snapshot.sourceFiles, designSourceRef);
    const sourceIdentity = createDesignSourceIdentity(snapshot.sourceLabel || snapshot.sourceIdentity?.name, sourceFiles);
    return JSON.stringify({ ...snapshot, version, source: null, sourceFiles, sourceIdentity });
  }
  return JSON.stringify({ ...snapshot, version });
}

export function decodeSessionSnapshot(value) {
  let parsed = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch (error) {
      throw new Error(`Invalid session JSON: ${error.message}`, { cause: error });
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Session snapshot must be an object");
  }
  if (parsed.version === 1) return migrateVersion1(parsed);
  if (![SESSION_CODEC_VERSION, FILE_SESSION_VERSION].includes(parsed.version)) {
    throw new Error(`Unsupported session version: ${parsed.version ?? "missing"}`);
  }
  return normalizeSession(parsed);
}

function migrateVersion1(value) {
  return normalizeSession({
    ...value,
    version: SESSION_CODEC_VERSION,
    domainId: "netlist",
    showPath: null, comparePathView: null, selectedObjectRef: null,
    documentId: null,
    unitId: value.moduleName || null,
    sourceIdentity: createSourceIdentity(value.sourceLabel, value.source)
  });
}

function invalidFiles(value, cause) {
  throw Object.assign(new Error("Saved design contains an invalid source file", { cause }), {
    code: "session.invalid-files", fileCount: Array.isArray(value.sourceFiles) ? value.sourceFiles.length : 0,
    moduleName: optionalString(value.moduleName)
  });
}

function restoreFiles(value) {
  const current = value.version === FILE_SESSION_VERSION;
  if (value.sourceFiles == null && !current) return value;
  if (!Array.isArray(value.sourceFiles) || (current && (!value.sourceFiles.length || value.source != null))) invalidFiles(value);
  const files = value.sourceFiles.map(file => {
    if (!current && typeof file?.text === "string" && !Object.hasOwn(file, "serverRef"))
      return designSourceRef({ name: file.name || "Verilog", text: file.text });
    if (!current) invalidFiles(value);
    let ref;
    try { ref = designSourceRef(file); }
    catch (error) { invalidFiles(value, error); }
    // Decoding cannot manufacture parsed input or authorize extra fields.
    if (Object.keys(file).some(key => !Object.hasOwn(ref, key)) ||
        ref.identity && Object.keys(file.identity).some(key => !Object.hasOwn(ref.identity, key))) invalidFiles(value);
    return ref;
  });
  if (!current && files.length <= 1) return { ...value, sourceFiles: files };
  const label = value.sourceLabel || value.sourceIdentity?.name;
  const sourceIdentity = createDesignSourceIdentity(label, files);
  const saved = value.sourceIdentity?.fingerprint;
  if (current) {
    if (saved !== sourceIdentity.fingerprint || value.sourceIdentity.size !== sourceIdentity.size) invalidFiles(value);
    return { ...value, sourceFiles: files, sourceIdentity };
  }
  const legacy = createSourceIdentity(label, legacyDesignSourcePayload(files));
  if (saved !== legacy.fingerprint && saved !== sourceIdentity.fingerprint) {
    return { ...value, sourceFiles: files, pathSourceUnverified: true, selectionSourceUnverified: true,
      comparePair: null, occurrenceContext: null };
  }
  const pair = value.comparePair;
  return { ...value, sourceFiles: files, sourceIdentity,
    ...(pair?.fingerprint === legacy.fingerprint && { comparePair: { ...pair, fingerprint: sourceIdentity.fingerprint } }) };
}

function normalizeSession(input) {
  const value = restoreFiles(input);
  return {
    ...value,
    ...((value.showPath || value.comparePathView) && !value.sourceIdentity?.fingerprint ? { pathSourceUnverified: true } : {}),
    ...(value.selectedObjectRef && !value.sourceIdentity?.fingerprint ? { selectionSourceUnverified: true } : {}),
    domainId: typeof value.domainId === "string" && value.domainId ? value.domainId : "netlist",
    documentId: optionalString(value.documentId),
    unitId: optionalString(value.unitId || value.moduleName),
    sourceIdentity: normalizeSourceIdentity(value.sourceIdentity, value.sourceLabel, value.source),
    presentationPolicy: normalizePresentationPolicy(value.presentationPolicy),
    ...(value.comparePresentationPolicies && typeof value.comparePresentationPolicies === "object" && !Array.isArray(value.comparePresentationPolicies)
      ? { comparePresentationPolicies: Object.fromEntries(["left", "right"].map(side =>
        [side, normalizePresentationPolicy(value.comparePresentationPolicies[side])])) } : {}),
    connectionProjectionVersion: Number.isSafeInteger(value.connectionProjectionVersion) && value.connectionProjectionVersion > 0
      ? value.connectionProjectionVersion : 0,
    focusedRootRefs: normalizeFocusedRootRefs(value.focusedRootRefs)
  };
}

function normalizePresentationPolicy(value) {
  const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  return {
    gateSymbolMode: source.gateSymbolMode === "conventional" ? "conventional" : "rectangle",
    ...(["bus", "bits"].includes(source.connectionMode) ? { connectionMode: source.connectionMode } : {})
  };
}

function optionalString(value) {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function normalizeFocusedRootRefs(value) {
  return (Array.isArray(value) ? value : [])
    .filter((ref) => isObjectRef(ref))
    .map((ref) => ({
      ...ref,
      ...(Array.isArray(ref.occurrencePath) ? { occurrencePath: [...ref.occurrencePath] } : {})
    }));
}
