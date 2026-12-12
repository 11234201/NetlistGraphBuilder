import { aigLevelFailureDetails, requireAigLevelTarget } from "./aig_level_input.js";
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
      const text = await file.text();
      if (request.isCurrent()) await open(event.target.dataset.domainId, { text, name: file.name }, null, request);
    } catch (error) {
      if (!request.isCurrent() || error?.name === "AbortError") return;
      diagnostics.failure(error, "import", "aig.file.read", {
        fileName: file.name, retainedPreviousView: hasWorkspace()
      }, "error", { domainId: "aig" });
    } finally { finishImport(request); }
  };
}

export function createAigCollectionFileInput({ beginImport, finishImport, addGraphs, diagnostics, hasWorkspace }) {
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
      const inputs = await Promise.all(files.map(async (file) => {
        try { return { name: file.name, text: await file.text() }; }
        catch (error) { readFailureFile ??= file.name; throw error; }
      }));
      if (!request.isCurrent()) return;
      return await addGraphs(inputs, request);
    } catch (error) {
      if (!request.isCurrent() || error?.name === "AbortError") return;
      const fileName = readFailureFile ?? (files.length === 1 ? files[0].name : undefined);
      diagnostics.failure(error, "import", "aig.collection.add", {
        ...context, ...(fileName === undefined ? {} : { fileName: String(fileName).slice(0, 300) })
      }, "error", owner);
    } finally { finishImport?.(request); }
  };
}

export function createAigSourceActions({ windowTarget, storage, collection, open, beginImport, diagnostics,
  isActive, readSource, currentView, addGraphs, setStatus }) {
  return {
    async initialize(fallback) {
      try {
        const saved = startupParameters(windowTarget.location.search).size ? null : storage.load();
        if (saved) {
          const entry = collection.restore(saved);
          const request = beginImport();
          const restored = await open("aig", entry.source, { ...entry.view, source: entry.source, graphId: entry.id }, request);
          if (restored || !request.isLatest()) return;
        }
      } catch (error) { diagnostics.failure(error, "persistence", "aig.workspace.load"); }
      await fallback();
    },
    imports: Object.freeze({
      levelTarget: () => isActive() ? collection.active() : null,
      openAigText(text, { label, request, append, presentationPolicy, deferLayout, levelFile, onFailureContext = () => {} }) {
        const input = { text, name: label, ...(levelFile ? { levelFile } : {}) };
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
      async loadLevelText(text, { label, request, levelTarget, onFailureContext = () => {} }) {
        const graphId = isActive() && readSource() ? collection.active() : null;
        try { requireAigLevelTarget(graphId, levelTarget); }
        catch (error) {
          forwardInputFailure(onFailureContext, { operation: "aig.level.import", domainId: "aig",
            graphId: levelTarget === undefined ? graphId : levelTarget, activeGraphId: graphId, fileName: label });
          throw error;
        }
        return open("aig", { ...readSource(), levelFile: { name: label, text } },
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
