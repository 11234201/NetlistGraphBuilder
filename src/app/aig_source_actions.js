import { aigLevelFailureDetails, readAigSourceFile, requireAigLevelTarget } from "./aig_level_input.js";
import { collectionLimits } from "../persistence/aig_collection_storage.js";
import { sameAigIdentity } from "../persistence/aig_source.js";
import { preparedAigModel } from "../domains/aig/remote_aig.js";
import { getQuickInputPriority } from "./quickInput.js";
import { startupParameters } from "./startup_parameters.js";

export function forwardInputFailure(report, details) {
  try { report?.(details); } catch { /* Preserve the original failure when the diagnostic sink fails. */ }
}

export function createAigFileInput({ beginImport, finishImport, open, diagnostics, hasWorkspace }) {
  return async (event) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    const request = beginImport();
    try {
      const text = await readAigSourceFile(file, request.signal);
      if (request.isCurrent()) await open(event.target.dataset.domainId, { text, name: file.name }, null, request);
    } catch (error) {
      if (!request.isCurrent() || error?.name === "AbortError") return;
      diagnostics.failure(error, "import", "aig.file.read", {
        fileName: file.name, retainedPreviousView: hasWorkspace()
      }, "error", { domainId: "aig" });
    } finally { finishImport(request); }
  };
}

export function createAigCollectionFileInput({ beginImport, finishImport, addGraphs, diagnostics, hasWorkspace,
  capacity = () => collectionLimits, initialView }) {
  let serial = 0;
  return async (event) => {
    const files = [...event.target.files];
    event.target.value = "";
    if (!files.length) return;
    const request = beginImport();
    const owner = diagnostics.context();
    const context = { requestId: `aig-collection-input:${++serial}`, fileCount: files.length,
      fileNames: files.slice(0, 8).map((file) => String(file.name).slice(0, 300)),
      retainedPreviousView: hasWorkspace() };
    let readFailureFile;
    try {
      const view = initialView?.();
      const available = capacity();
      if (files.length > available.graphs) {
        throw Object.assign(new Error(`AIG collection capacity exceeded. Space for ${available.graphs} more graph(s).`),
          { code: "COLLECTION_LIMIT" });
      }
      const inputs = [];
      let remaining = available.characters;
      for (const file of files) {
        if (!request.isCurrent()) return;
        readFailureFile = file.name;
        const text = await readAigSourceFile(file, request.signal, remaining);
        inputs.push({ name: file.name, text });
        remaining -= text.length;
      }
      readFailureFile = undefined;
      if (!request.isCurrent()) return;
      return await addGraphs(inputs, request, view);
    } catch (error) {
      if (!request.isCurrent() || error?.name === "AbortError") return;
      const fileName = readFailureFile ?? (files.length === 1 ? files[0].name : undefined);
      diagnostics.failure(error, "import", "aig.collection.add", {
        ...context, ...(fileName === undefined ? {} : { fileName: String(fileName).slice(0, 300) })
      }, "error", owner);
    } finally { finishImport?.(request); }
  };
}

// A failed graph is isolated, while an unavailable attachment leaves its
// graph available for explicit recovery without levels. Fetch dormant models
// now so switching graphs later never depends on the server connection.
async function restoreFiles(saved, request, restore, windowTarget, onProgress) {
  const files = [], owners = [];
  for (const entry of saved.entries) {
    function include(kind, file) {
      if (!file?.serverRef) return;
      files.push({ kind, name: file.name, identity: file.identity, serverRef: file.serverRef });
      owners.push(entry);
    }
    include("aig", entry.source);
    if (!entry.levelIssue) include("level", entry.source.levelFile);
  }
  let results;
  try { results = await restore(files, { signal: request.signal, onProgress }, windowTarget); }
  catch (error) {
    if (request.signal.aborted || error?.name === "AbortError") throw error;
    results = files.map(() => ({ error }));
  }
  request.signal.throwIfAborted();
  const unavailable = [...(saved.unavailable || [])];
  const failed = new Set();
  for (const [index, file] of files.entries()) {
    const entry = owners[index];
    if (failed.has(entry)) continue;
    try {
      const item = results?.[index];
      if (item?.error) throw item.error;
      if (item?.serverRef !== file.serverRef || !sameAigIdentity(item.identity, file.identity) ||
          !preparedAigModel(file.kind, item) ||
          (file.kind === "aig" && entry.source.format && entry.source.format !== item.parsed.format))
        throw Object.assign(new Error("Saved AIG file changed. Reopen the original file."), { code: "aig.source-mismatch" });
      if (file.kind === "level") entry.source.levelFile = item;
      else entry.source = { ...entry.source, ...item, format: item.parsed.format };
    } catch (error) {
      if (file.kind === "level") entry.levelIssue = { expected: { version: 1, ...file.identity }, error };
      else {
        unavailable.push({ id: entry.id, name: file.name, error });
        failed.add(entry);
      }
    }
  }
  return { ...saved, entries: saved.entries.filter(entry => !failed.has(entry)), unavailable };
}

export function createAigSourceActions({ windowTarget, storage, collection, open, beginImport, finishImport, readTask, restoreAigSources, diagnostics,
  isActive, readSource, currentView, addGraphs, setStatus, showRecovery }) {
  return {
    async initialize(fallback) {
      let request;
      try {
        let saved = startupParameters(windowTarget.location.search).size ? null : storage.load();
        if (saved) {
          if (saved.entries?.some(({ source, levelIssue }) => source.serverRef || !levelIssue && source.levelFile?.serverRef)) {
            request = beginImport(undefined, { operation: "aig.workspace.load", title: "Restoring AIG graphs" });
            saved = await restoreFiles(saved, request, restoreAigSources, windowTarget, readTask?.()?.update);
            if (!request.isCurrent()) return;
          }
          const entry = collection.restore(saved);
          const unavailable = saved.unavailable || [];
          const mismatches = (saved.entries ?? [saved]).filter(item => item.levelIssue);
          if (mismatches.length) diagnostics.emit("warning", "persistence", "Saved AIG levels could not be verified", {
            operation: "aig.workspace.load", code: "aig.level-mismatch", graphId: mismatches[0].id,
            graphCount: mismatches.length, recovery: "choose-without-levels", error: mismatches[0].levelIssue.error
          });
          if (unavailable.length) diagnostics.emit("warning", "persistence", "Some saved AIG graphs are unavailable", {
            operation: "aig.workspace.load", code: "aig.workspace.partial", graphId: unavailable[0].id,
            fileName: unavailable[0].name, unavailableCount: unavailable.length, retainedCount: saved.entries.length,
            error: unavailable[0].error, recovery: "keep-validated-graphs"
          });
          if (entry && !entry.levelIssue) {
            request ??= beginImport();
            const restored = await open("aig", entry.source, { ...entry.view, source: entry.source, graphId: entry.id }, request);
            if (!request.isLatest()) return;
            if (restored) { if (unavailable.length) showRecovery?.(unavailable, false); return; }
          }
          // Do not let the built-in example erase an otherwise healthy saved
          // collection. Recovery is explicit, so a failed layout cannot loop.
          if (showRecovery) { showRecovery(unavailable, saved.entries.length > 0, entry?.id); return; }
        }
      } catch (error) {
        if (request?.signal.aborted || error?.name === "AbortError") return;
        diagnostics.failure(error, "persistence", "aig.workspace.load");
      } finally { if (request) finishImport?.(request); }
      await fallback();
    },
    imports: Object.freeze({
      levelTarget: () => isActive() ? collection.active() : null,
      openAigText(text, { label, request, append, presentationPolicy, deferLayout, preparedAig, levelFile, onFailureContext = () => {} }) {
        const graph = preparedAig ?? { text, name: label };
        const input = levelFile ? { ...graph, levelFile } : graph;
        const focus = deferLayout === undefined ? undefined : { viewMode: deferLayout ? "search-first" : "whole" };
        const view = { presentationPolicy, focus };
        if (append) {
          const graphId = collection.active();
          return addGraphs([input], request, view).catch((error) => {
            if (error?.name !== "AbortError" && request?.isCurrent?.() !== false) {
              forwardInputFailure(onFailureContext, levelFile ? aigLevelFailureDetails(input, error)
                : { operation: "aig.collection.add", domainId: "aig", graphId,
                    fileName: label, viewMode: focus?.viewMode, retainedPreviousView: isActive() });
            }
            throw error;
          });
        }
        return open("aig", input, view, beginImport(request), onFailureContext);
      },
      async loadLevelText(text, { label, request, levelTarget, preparedLevel, onFailureContext = () => {} }) {
        const graphId = isActive() && readSource() ? collection.active() : null;
        try { requireAigLevelTarget(graphId, levelTarget); }
        catch (error) {
          forwardInputFailure(onFailureContext, { operation: "aig.level.import", domainId: "aig",
            graphId: levelTarget === undefined ? graphId : levelTarget, activeGraphId: graphId, fileName: label });
          throw error;
        }
        return open("aig", { ...readSource(), levelFile: preparedLevel ?? { name: label, text } },
          { ...currentView(), graphId, levelUpdate: true }, beginImport(request), onFailureContext);
      },
      route(kind, run) {
        if (isActive() && kind !== "netlist" && kind !== "aig" && kind !== "level") { setStatus("This import is unavailable in the current view. Open a netlist first."); return Promise.resolve(null); }
        return run();
      },
      // Leave the domain successfully before applying Netlist-only attachments.
      // Within Netlist, keep the existing library-first batch policy.
      priority: (kind) => isActive() && kind === "netlist" ? -2 : getQuickInputPriority(kind)
    })
  };
}
