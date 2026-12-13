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

export function prepareProviderView(document, view) {
  if (!document || !view || !document.model.modules.some(module => module.name === view.moduleName)) return null;
  const restore = { moduleName: view.moduleName };
  if (document.model.lazy && view.designId === document.model.provider.designId && view.providerPath?.enabled)
    restore.providerPath = view.providerPath;
  const occurrence = view.occurrenceContext;
  if (occurrence && Array.isArray(occurrence.occurrencePath) && occurrence.occurrencePath.length <= 64) {
    let owner = document.model.modules.find(module => module.name === occurrence.rootModuleName);
    for (const name of occurrence.occurrencePath) {
      const cell = owner?.cells.find(item => (item.instance ?? item.name) === name && item.isHinst !== false);
      owner = document.model.modules.find(module => module.name === cell?.type);
    }
    if (owner?.name === view.moduleName || document.model.lazy) restore.occurrenceContext = {
      rootModuleName: occurrence.rootModuleName, occurrencePath: [...occurrence.occurrencePath] };
  }
  for (const key of ["transform", "viewportFrame", "viewMode", "focusedRootNodeIds", "faninDepth", "fanoutDepth", "coneDepth"])
    if (view[key] !== undefined) restore[key] = view[key];
  return restore;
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
