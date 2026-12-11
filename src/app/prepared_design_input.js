import { createDocumentEnvelope } from "../contracts/document.js";
import { ProviderDtoError } from "../contracts/data_provider.js";

// Prepared Provider input is an explicit import capability. It carries an
// immutable IR document, never a generated source string or a persisted file.
export function prepareProviderDocument(value, { append, compareSide, source } = {}) {
  if (!value) return null;
  if (append || compareSide || source !== null)
    throw new ProviderDtoError("$.document", "prepared documents require an explicit source replacement");
  if (value.domainId !== "netlist" || value.source?.mediaType !== "application/vnd.ngb.provider+json" ||
      !Array.isArray(value.model?.modules) || !value.model.modules.length || !value.model.provider)
    throw new ProviderDtoError("$.document", "expected a prepared Provider netlist document");
  return createDocumentEnvelope(value);
}

export function preparedDesignSources(label) {
  return { nextSourceFiles: [], restoreMulti: false, canAppend: false, effectiveLabel: label };
}

export function assertProviderFileMerge(document, append, compareSide) {
  if ((append || compareSide) && document?.source?.mediaType === "application/vnd.ngb.provider+json")
    throw Object.assign(new Error("Adding source files to a live Provider snapshot is unavailable; open the file as a replacement"),
      { code: "provider.mixed-source-append" });
}

export function providerInputIdentity(document) {
  return JSON.stringify([document.documentId, document.sourceRevision]);
}

export function installInputDocument(documents, sessions, previous, document) {
  const installed = documents.open(document);
  if (previous && previous.documentId !== document.documentId) {
    sessions.closeByDocument(previous.documentId);
    documents.close(previous.documentId);
  }
  sessions.closeByDocument(document.documentId);
  return installed;
}
