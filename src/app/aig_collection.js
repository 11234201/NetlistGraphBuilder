import { aigSourceCharacters, collectionLimits } from "../persistence/aig_collection_storage.js";
import { aigFileIdentity } from "../persistence/aig_source.js";

function sameSource(left, right) {
  return left.name === right.name && left.serverRef === right.serverRef &&
    (left.serverRef ? left.parsed === right.parsed : left.text === right.text);
}

export function createAigCollection({ validate, activate, render }) {
  let entries = [], activeId = null, serial = 0, pendingBatch = null;
  const pendingIdentities = new WeakMap();
  const find = id => entries.find(entry => entry.id === id);
  // This token belongs to the graph, never to its filename, session, or
  // serialized data. The first open has no installed graph until commit.
  function geometryIdentity(id, request) {
    if (id) return find(id)?.geometryIdentity;
    if (!request) return {};
    if (!pendingIdentities.has(request)) pendingIdentities.set(request, {});
    return pendingIdentities.get(request);
  }
  function capacity() {
    return { graphs: collectionLimits.graphs - entries.length,
      characters: entries.reduce((sum, entry) => sum - aigSourceCharacters(entry.source), collectionLimits.characters) };
  }
  const list = () => entries.map(({ id, source, identity }) => ({
    id, name:source.name, format:source.format, fingerprint:identity.fingerprint, active:id === activeId,
    ...(source.levelFile ? { levelFileName: source.levelFile.name } : {})
  }));
  function make(source) {
    return { id: "g" + ++serial, source, identity: aigFileIdentity(source), view: {}, geometryIdentity: {} };
  }
  function changed() { render(list(), activeId); }
  function commit(source, id, request) {
    if (id) {
      const entry = entries.find((item) => item.id === id);
      if (entry && (entry.levelIssue || entry.source.levelFile !== source.levelFile)) {
        entry.source = source;
        delete entry.levelIssue;
      }
      activeId = id;
    } else {
      const batch = pendingBatch;
      const acceptingBatch = batch && (!request || batch.request === request) &&
        sameSource(source, batch.first) && !batch.request.signal.aborted;
      entries = acceptingBatch ? batch.entries : [make(source)];
      entries[0].geometryIdentity = geometryIdentity(null, request);
      pendingIdentities.delete(request);
      activeId = entries[0].id;
      if (acceptingBatch) {
        entries[0].source = source;
        batch.result = { added:list(), activeGraphId:activeId, graphCount:entries.length };
      }
    }
    changed();
  }
  function restore(saved) {
    entries = saved.entries.map((entry) => ({ ...entry, geometryIdentity: {},
      identity: entry.identity || aigFileIdentity(entry.source) }));
    activeId = saved.activeId;
    serial = Math.max(serial, saved.serial || 0, ...entries.map(({ id }) => Number(id.slice(1))));
    return entries.find((entry) => entry.id === activeId);
  }
  async function remove(id, request) {
    request.signal.throwIfAborted();
    const index = entries.findIndex(entry => entry.id === id);
    if (index < 0) throw Object.assign(new Error("Graph not found"), { code: "GRAPH_NOT_FOUND" });
    if (entries.length < 2) throw Object.assign(new Error("Keep at least one AIG open"), { code: "LAST_GRAPH" });
    if (id === activeId) {
      const next = entries[index + 1] || entries[index - 1];
      await switchTo(next.id, request);
      request.signal.throwIfAborted();
      if (activeId !== next.id || entries[index]?.id !== id) throw new DOMException("Graph changed", "AbortError");
    }
    entries.splice(index, 1);
    changed();
  }
  async function switchTo(key, request) {
    const exact = entries.find((entry) => entry.id === key);
    const matches = exact ? [exact] : entries.filter((entry) => entry.source.name === key);
    if (matches.length !== 1) throw Object.assign(new Error(matches.length ? "Ambiguous graph name" : "Graph not found"), {
      code: matches.length ? "AMBIGUOUS_GRAPH" : "GRAPH_NOT_FOUND", candidates: matches.map(({ id }) => id) });
    const entry = matches[0];
    requireValidLevels(entry);
    if (entry.id !== activeId) await activate(entry.source, { ...entry.view, graphId: entry.id }, request);
    return list().find((item) => item.id === entry.id);
  }
  function requireValidLevels(entry) {
    if (entry.levelIssue) throw Object.assign(
      new Error("Saved Level file changed. Open Graphs to recover this AIG without levels."),
      { code: "aig.level-mismatch", graphId: entry.id });
  }
  async function recover(id, request, searchFirst, withoutLevels = false) {
    const entry = find(id);
    if (!entry) throw Object.assign(new Error("Graph not found"), { code: "GRAPH_NOT_FOUND" });
    const view = searchFirst ? { presentationPolicy: entry.view?.presentationPolicy, focus: { viewMode: "search-first" } } : entry.view;
    if (!withoutLevels) requireValidLevels(entry);
    const source = { ...entry.source };
    if (withoutLevels) delete source.levelFile;
    await activate(source, { ...view, graphId: id, source }, request);
  }
  async function add(inputs, request, initialView) {
    request.signal.throwIfAborted();
    if (!inputs.length) throw new Error("Choose at least one AIG");
    const fileResults = failedIndex => inputs.map((source, index) => ({
      name:source.name, status:index === failedIndex ? "failed" : "uncommitted"
    }));
    const available = capacity();
    let characters = 0;
    for (const [index, input] of inputs.entries()) {
      characters += aigSourceCharacters(input);
      if (index >= available.graphs || characters > available.characters)
        throw Object.assign(new Error("AIG collection capacity exceeded"), { code:"COLLECTION_LIMIT", files:fileResults(index) });
    }
    // The first open already performs the full parse. Validate the dormant
    // entries first, so no document is published or retained on failure.
    const oldLength = entries.length;
    const validated = [...inputs];
    for (const [index, input] of inputs.entries()) {
      if (!oldLength && index === 0) continue;
      try {
        request.signal.throwIfAborted();
        const validation = validate(input, request);
        const format = typeof validation?.then === "function" ? await validation : validation;
        request.signal.throwIfAborted();
        if (typeof format === "string") validated[index] = { ...input, format };
      }
      catch (error) {
        if (!request.signal.aborted && error.name !== "AbortError") error.files = fileResults(index);
        throw error;
      }
    }
    request.signal.throwIfAborted();
    const stagedEntries = validated.map(source => ({ ...make(source), view: { ...initialView } }));
    if (!oldLength) {
      // Opening the first graph also installs the rest of its validated batch.
      // The renderer and persistence never observe an intermediate collection.
      const batch = { first:validated[0], entries:stagedEntries, request };
      pendingBatch = batch;
      try {
        await activate(batch.first, initialView ?? null, request);
        if (!batch.result) throw new DOMException("AIG import superseded", "AbortError");
        return batch.result;
      } catch (error) {
        if (!request.signal.aborted && error.name !== "AbortError") error.files = fileResults(0);
        throw error;
      } finally { if (pendingBatch === batch) pendingBatch = null; }
    }
    entries.push(...stagedEntries);
    changed();
    return { added: list().slice(oldLength), activeGraphId: activeId, graphCount: entries.length };
  }
  function checkReplacement(source) {
    const current = find(activeId);
    if (!current || !sameSource(current.source, source))
      throw Object.assign(new Error("The target AIG changed"), { code: "aig.level.graph-changed" });
    const characters = entries.reduce((sum, entry) => sum + aigSourceCharacters(entry.id === activeId ? source : entry.source), 0);
    if (characters > collectionLimits.characters) throw Object.assign(new Error("AIG collection capacity exceeded"), { code: "COLLECTION_LIMIT" });
  }
  function remember(view) {
    const active = find(activeId);
    if (!active) return false;
    active.view = view;
    return true;
  }
  return { add, commit, restore, list, switchTo, recover, remove, capacity, geometryIdentity, checkReplacement, active: () => activeId,
    file(id, level) {
      const source = find(id)?.source;
      return level ? source?.levelFile : source;
    },
    summary() {
      const remaining = capacity();
      return { limit: collectionLimits.graphs, characterLimit: collectionLimits.characters,
        characters: collectionLimits.characters - remaining.characters,
        graphs: list().map((graph, index) => {
          const { focus, presentationPolicy } = entries[index].view;
          const { source, levelIssue } = entries[index];
          return { ...graph, characters: aigSourceCharacters(source), levelIssue: Boolean(levelIssue),
            serverGraph: Boolean(source.serverRef), serverLevel: Boolean(source.levelFile?.serverRef),
            viewMode: focus?.viewMode || "whole", path: Boolean(focus?.showPath?.enabled),
            viewStyle: presentationPolicy?.viewStyle };
        }) };
    },
    clear() { entries = []; activeId = null; changed(); },
    remember,
    save(view, storage, options) {
      if (!remember(view)) return;
      return storage.save(entries, activeId, { ...options, serial });
    }
  };
}
