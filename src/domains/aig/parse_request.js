import { createDocumentEnvelope } from "../../contracts/document.js";
import { importAigSource } from "./aig_import.js";
import { applyAigLevelFile } from "./aig_level.js";
import { buildAigSearchIndex } from "./aig_query.js";
import { restoreAigView } from "./aig_restore_view.js";

export function parseAigRequest(request, report) {
  const { text, name, format, levelFile, previous, documentId, sourceRevision, validateOnly } = request;
  if (!previous || levelFile) report({ phase: "parse", detail: previous ? "Applying AIG levels" : "Parsing AIG" });
  const imported = previous
    ? levelFile ? applyAigLevelFile(previous, levelFile) : previous
    : importAigSource(text, { name, format, levelFile,
      onNormalize: () => report({ phase: "normalize", detail: "Normalizing AIG" }) });
  // An inactive member of a collection needs only a validated format.
  if (validateOnly) return imported.format;
  report({ phase: "index", detail: "Indexing AIG" });
  const document = createDocumentEnvelope({ domainId: "aig", documentId: documentId || "document:aig",
    sourceRevision: sourceRevision || 1, source: { name, kind: "text", size: request.size }, model: imported });
  const searchIndex = buildAigSearchIndex(document.model.model);
  if (!request.legacyView || imported.format !== "blif") return { ...document, searchIndex };
  report({ phase: "restore", detail: "Restoring AIG identities" });
  return { ...document, searchIndex, migrated: restoreAigView(document, request.legacyView) };
}
