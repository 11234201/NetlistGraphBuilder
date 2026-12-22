import { createDomainWorkspaceStorage } from "./domain_workspace_storage.js";
import { aigFileIdentity, aigFileRef, aigSourceCharacters, aigSourceRecord, hasServerAig, sameAigIdentity } from "./aig_source.js";
export { aigSourceCharacters } from "./aig_source.js";
import { defaultAigNormalizationVersion, isAigNormalizationVersion } from "../contracts/aig_identity.js";

const manifestKey = "ngb.aig-collection.v1";
const sourcePrefix = "ngb.aig-source.";
const levelVersion = 1;
export const collectionLimits = Object.freeze({ graphs: 64, characters: 32 * 1024 * 1024 });

export function createAigCollectionStorage(readStorage) {
  const legacy = createDomainWorkspaceStorage(readStorage);
  const written = new Map();
  const levelIdentities = new WeakMap();
  function levelRecord(source) {
    const file = source.levelFile;
    if (!file) return null;
    if (!levelIdentities.has(file)) levelIdentities.set(file,
      { version: levelVersion, ...aigFileIdentity(file) });
    return levelIdentities.get(file);
  }
  let failedSources;
  function discard() {
    const storage = readStorage();
    storage.removeItem(manifestKey);
    for (const key of Object.keys(storage)) if (key.startsWith(sourcePrefix)) storage.removeItem(key);
    written.clear();
  }
  function clear() {
    failedSources = null;
    written.clear();
    legacy.clear();
    discard();
  }
  function save(entries, activeId, { retry = false, serial, onFailure } = {}) {
    // Keep recording in-memory views, but do not serialize megabytes again on
    // every selection after quota denial. A changed source set may now fit.
    if (!retry && failedSources?.length === entries.length &&
        entries.every(({ source }, index) => source === failedSources[index])) return false;
    let stage = "storage", failedRecordId;
    try {
      const storage = readStorage();
      // Migrate old singleton archives once. Every view, including a single
      // graph without Level data, now has a separate immutable source record.
      if (!written.size) {
        legacy.clear();
        if (storage.getItem(manifestKey)) discard();
      }
      const live = new Set(entries.map((entry) => entry.id));
      stage = "remove";
      for (const id of written.keys()) if (!live.has(id)) {
        failedRecordId = id;
        storage.removeItem(sourcePrefix + id);
        written.delete(id);
      }
      const records = entries.map(({ id, source, view, identity, levelIssue }) => {
        stage = "source";
        failedRecordId = id;
        if (written.get(id) !== source) {
          storage.setItem(sourcePrefix + id, JSON.stringify(aigSourceRecord(source)));
          written.set(id, source);
        }
        const { normalizationVersion = defaultAigNormalizationVersion(source.format ?? source.parsed?.format),
          viewport, selectedId, presentationPolicy, focus, panels, mapping, pathSourceMismatch } = view || {};
        return { id, identity: identity || aigFileIdentity(source),
          levelIdentity: levelIssue ? levelIssue.expected : levelRecord(source),
          view: { normalizationVersion, viewport, selectedId, presentationPolicy, focus, panels, mapping, pathSourceMismatch } };
      });
      stage = "manifest";
      failedRecordId = undefined;
      const version = entries.some(({ source }) => hasServerAig(source)) ? 4 : 3;
      storage.setItem(manifestKey, JSON.stringify({ version, activeId, records, serial }));
      failedSources = null;
      return true;
    } catch (error) {
      try { onFailure?.({ stage, failedRecordId, activeGraphId: activeId }); } catch { /* Preserve the storage error. */ }
      try { clear(); } catch (cleanup) { throw new AggregateError([error, cleanup], "Collection persistence failed", { cause: error }); }
      finally { failedSources = entries.map(entry => entry.source); }
      throw error;
    }
  }
  function load() {
    const storage = readStorage();
    const raw = storage.getItem(manifestKey);
    if (!raw) {
      const saved = legacy.load();
      if (!saved) return null;
      const { source, graphId, ...view } = saved;
      if (aigSourceCharacters(source) > collectionLimits.characters) throw new Error("Archived AIG sources exceed the collection limit");
      const id = validId(graphId) ? graphId : "g1";
      return { activeId: id, entries: [{ id, source, view }] };
    }
    const manifest = JSON.parse(raw);
    if (![3, 4].includes(manifest.version) || !Array.isArray(manifest.records) || manifest.records.length > collectionLimits.graphs)
      throw new Error("Invalid AIG collection manifest");
    // A damaged member is recoverable only when the manifest unambiguously
    // names every graph. Never resolve an invalid reference by filename.
    const ids = new Set();
    let serial = manifest.serial ?? 0;
    if (!Number.isSafeInteger(serial) || serial < 0) throw new Error("Invalid AIG collection serial");
    for (const record of manifest.records) {
      const id = record?.id;
      if (!validId(id) || ids.has(id)) throw new Error("Invalid or duplicate archived graph ID");
      ids.add(id);
      serial = Math.max(serial, Number(id.slice(1)));
    }
    if (!ids.has(manifest.activeId)) throw new Error("Invalid active graph in collection");
    const entries = [], unavailable = [];
    let characters = 0;
    for (const { id, view, identity, levelIdentity } of manifest.records) {
      try {
        const { levelFile, ...graph } = JSON.parse(storage.getItem(sourcePrefix + id));
        const source = aigSourceRecord(graph, manifest.version === 4);
        const actualIdentity = aigFileIdentity(source);
        if (!sameAigIdentity(actualIdentity, identity))
          throw new Error("AIG collection source missing or mismatched: " + id);
        // Older v3 records had no Level identity. Migrate those after their
        // normal import. Newer records explicitly distinguish no attachment.
        let levelIssue;
        if (levelFile !== undefined) {
          try { source.levelFile = aigFileRef(levelFile, manifest.version === 4); }
          catch (error) { levelIssue = { expected: { version: 0 }, error }; }
        }
        if (!levelIssue && (levelIdentity !== undefined || manifest.version === 4)) {
          const actual = levelRecord(source);
          if (actual ? levelIdentity?.version !== levelVersion || !sameAigIdentity(actual, levelIdentity) : levelIdentity !== null) {
            levelIssue = { expected: levelIdentity ?? { version: 0 } };
          }
        }
        const size = aigSourceCharacters(source);
        if (size + characters > collectionLimits.characters) throw new Error("Archived AIG sources exceed the collection limit");
        const { normalizationVersion = 1 } = view || {};
        if (!isAigNormalizationVersion(normalizationVersion)) throw new Error("Unsupported AIG identity version: " + id);
        entries.push({ id, source, view: { ...view, normalizationVersion }, identity: actualIdentity, ...(levelIssue && { levelIssue }) });
        characters += size;
      } catch (error) {
        unavailable.push({ id, name: typeof identity?.name === "string" ? identity.name.slice(-160) : "", error });
      }
    }
    // Keep failed members intact until a successful activation commits the
    // repaired collection. Their obsolete keys must then release quota too.
    for (const { id } of unavailable) written.set(id, null);
    for (const { id, source } of entries) written.set(id, source);
    return { entries, activeId: manifest.activeId, serial, unavailable };
  }
  return { load, save, clear };
}

function validId(id) {
  return typeof id === "string" && /^g[1-9][0-9]*$/.test(id) && Number.isSafeInteger(Number(id.slice(1)));
}
