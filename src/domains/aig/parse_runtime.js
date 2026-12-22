import { runWorkerTask } from "../../foundation/worker_task.js";
import { adoptWorkerSnapshot } from "../../foundation/immutable_snapshot.js";
import { isLegacyAigNormalizationVersion } from "../../contracts/aig_identity.js";
import { buildAigSearchIndex } from "./aig_query.js";
import { parseAigRequest } from "./parse_request.js";
import { restoreAigView } from "./aig_restore_view.js";
import { preparedAigModel } from "./remote_aig.js";

const indexes = new WeakMap();
const migrations = new WeakMap();
const geometryOwners = new WeakMap();

// Tokens never cross the Worker or storage boundary. Standalone imports
// keep a private cache namespace for the document.
export function aigGeometryOwner(document) {
  return geometryOwners.get(document) || document;
}

export function readAigSearchIndex(document) {
  return indexes.get(document) || buildAigSearchIndex(document.model.model);
}

export function importAigDocument(input, context = {}) {
  return parse(input, context, false);
}

export function validateAigSource(input, context = {}) {
  return parse(input, context, true);
}

export function restoreImportedAigView(document, restore) {
  const migration = migrations.get(document);
  migrations.delete(document);
  return migration && migration.original === restore
    ? { ...restore, ...migration.migrated }
    : restoreAigView(document, restore);
}

function parse(input, context, validateOnly) {
  const { signal, onProgress, documentId, sourceRevision,
    workerFactory = signal && typeof Worker === "function"
      ? () => new Worker(new URL("./parse_worker.js", import.meta.url), { type: "module" }) : null } = context;
  const { name, format, text, levelFile } = input;
  // A server file owns its unannotated model for as long as the graph is
  // open. Replacing or removing a Level file always starts from that model.
  const base = preparedAigModel("aig", input);
  const rows = levelFile && preparedAigModel("level", levelFile);
  const previous = base ?? (levelFile && context.previousDocument?.model);
  // Only legacy BLIF views need the second normalization. Do not copy saved
  // source text or UI callbacks into the Worker alongside the input graph.
  const legacyView = workerFactory && !validateOnly && isLegacyAigNormalizationVersion(context.restore?.normalizationVersion)
    ? Object.fromEntries(["normalizationVersion", "selectedId", "focus", "panels", "mapping"]
      .filter(field => Object.hasOwn(context.restore, field)).map(field => [field, context.restore[field]]))
    : null;
  return runWorkerTask({ name, format, levelFile: rows ? { name: levelFile.name, parsed: rows } : levelFile,
    size: base ? input.size : text?.length, ...(!previous && { text }),
    previous, documentId, sourceRevision, validateOnly, legacyView }, {
    workerFactory, signal, onProgress, runInline: parseAigRequest,
    adopt: value => adoptWorkerSnapshot(value, { signal, reuseDescendants: true }),
    finish(value) {
      const valid = validateOnly ? ["abc-dot", "blif"].includes(value)
        : value?.domainId === "aig" && Array.isArray(value.model?.model?.nodes) && Array.isArray(value.searchIndex)
          && (!documentId || value.documentId === documentId) && (!sourceRevision || value.sourceRevision === Number(sourceRevision));
      if (!valid) throw Object.assign(new TypeError("Invalid AIG import reply"), { code: "aig.invalid-import-reply" });
      if (validateOnly) return value;
      const { searchIndex, migrated, ...document } = value;
      if (migrated) migrations.set(document, { original: context.restore, migrated });
      const owner = context.restore?.geometryIdentity;
      if (owner && typeof owner === "object") geometryOwners.set(document, owner);
      indexes.set(document, searchIndex);
      return Object.freeze(document);
    }
  });
}
