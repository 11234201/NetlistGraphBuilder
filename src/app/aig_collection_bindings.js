import { createAigCollection } from "./aig_collection.js";
import { createAigGraphManager } from "../ui/aig_graph_manager.js";
import { createAigFileInput, createAigCollectionFileInput } from "./aig_source_actions.js";
import { openAigExample } from "./aig_example.js";
import { sanitizeDownloadFileName } from "../platform/browser_download.js";

export function bindAigCollection({ document, registry, get, diagnostics, setStatus, importRequests, download,
  isActive, canStartAigCollection, readSource, currentView, persist, beginImport, finishImport, readTask,
  open, retainGraphs }) {
  const graphSelect = get("aigGraphSelect");
  const activations = new WeakMap();
  function paintSelector(list, active) {
    graphSelect.replaceChildren(...list.map(item => new Option(item.name + " (" + item.id + ")", item.id)));
    graphSelect.hidden = list.length < 2;
    graphSelect.value = active || "";
    graphSelect.title = graphSelect.selectedOptions[0]?.textContent || "";
  }
  const collection = createAigCollection({
    validate: (input, request) => registry.require("aig").validateSource(input, {
      signal: request.signal, onProgress: readTask()?.update
    }),
    activate: async (input, restore, request) => {
      const result = await open("aig", input, restore, beginImport(request), details => {
        activations.set(request, { ...details, graphId: restore?.graphId, fileName: input.name });
      });
      if (!result) throw new DOMException("AIG import superseded", "AbortError");
    },
    render(list, active) {
      retainGraphs(list, active);
      graphManager.refresh(list);
      // The workspace has committed. The optional shortcut cannot invalidate
      // that commit or prevent the new collection from being saved.
      try { paintSelector(list, active); }
      catch (error) {
        let retryError;
        try { paintSelector(list, active); }
        catch (second) { graphSelect.hidden = true; retryError = second; }
        diagnostics.emit("warning", "render", retryError ? "Graph selector unavailable. Use Graphs." : "Graph selector restored",
          { ...diagnostics.context(), graphId: active, operation: "aig.collection.selector", code: "aig.collection.selector-failed",
            error, retryError, recovery: retryError ? "use-graphs" : "repainted" });
      }
    }
  });
  const graphManager = createAigGraphManager({ document, read: collection.summary,
    choose: (id, recovering, searchFirst, withoutLevels) =>
      changeGraph(id, recovering ? "recover" : "select", searchFirst, withoutLevels),
    saveFile(id, level) {
      const file = collection.file(id, level);
      if (!file || file.serverRef || typeof file.text !== "string") return;
      try {
        download.text(file.text, sanitizeDownloadFileName(file.name) || (level ? "levels.level" : "design.txt"));
      } catch (error) {
        diagnostics.failure(error, "export", "aig.collection.download", { graphId: id, fileName: file.name,
          fileKind: level ? "level" : "design", recovery: "keep-in-memory" });
      }
    },
    remove: id => changeGraph(id, "remove"), retrySave: () => persist(true) });

  get("aigFileInput").addEventListener("change", createAigFileInput({
    beginImport, finishImport, open, diagnostics, hasWorkspace: isActive
  }));
  const exampleDialog = get("aigExampleDialog");
  get("aigExampleButton").addEventListener("click", () => {
    get("aigExampleDestination").textContent = isActive()
      ? "Add aig_structure_demo.blif to this collection and switch to it. Your other graphs stay open."
      : "Open aig_structure_demo.blif in Whole view on this page. This replaces the current view.";
    get("aigExampleStart").textContent = isActive() ? "Add and open example" : "Open example";
    exampleDialog.returnValue = "";
    exampleDialog.showModal();
  });
  exampleDialog.addEventListener("close", () => {
    if (exampleDialog.returnValue !== "start") return;
    const request = importRequests.begin();
    return openAigExample({ collection, active: isActive(), request, addGraphs, diagnostics,
      open: (domain, input, view, ticket, onFailure) => open(domain, input, view, beginImport(ticket), onFailure) });
  });
  function newGraphView() {
    return { focus: { viewMode: get("aigSearchFirstInput").checked ? "search-first" : "whole" } };
  }
  async function addGraphs(inputs, request = importRequests.begin(), initialView) {
    if (!isActive() && collection.list().length) throw Object.assign(new Error("Recover a saved AIG before adding graphs"), { code: "RESTORE_REQUIRED" });
    if (!isActive() && canStartAigCollection && !canStartAigCollection()) throw Object.assign(new Error("Open an AIG before appending to this netlist page"),{code:"DOMAIN_MISMATCH"});
    beginImport(request, { operation: "aig.collection.add", title: "Adding AIG graphs" });
    try {
      request.signal.throwIfAborted();
      readTask().update?.({ phase: "parse", detail: "Validating AIG graphs" });
      const result = await collection.add(inputs, request, { ...initialView, focus: initialView?.focus ?? newGraphView().focus });
      if (request.isCurrent()) {
        persist();
        setStatus("AIG graphs: " + result.graphCount);
      }
      return result;
    } finally { finishImport(request); }
  }
  async function changeGraph(graphId, action, searchFirst, withoutLevels) {
    const request = importRequests.begin();
    const owner = diagnostics.context();
    try {
      if (action === "recover") await collection.recover(graphId, request, searchFirst, withoutLevels);
      else if (action === "remove") {
        await collection.remove(graphId, request);
        if (!request.isCurrent()) return;
        persist();
        setStatus(`Removed ${graphId} · ${collection.list().length} AIG graph(s) remaining`);
      } else await collection.switchTo(graphId, request);
    } catch (error) {
      if (!request.isCurrent() || error?.name === "AbortError") return;
      const candidate = activations.get(request);
      const failedId = candidate?.graphId || error?.graphId || graphId;
      if (action !== "remove" || failedId !== graphId) graphManager.markFailed(failedId);
      diagnostics.failure(error, action === "recover" ? "persistence" : "navigation", "aig.collection." + action,
        { graphId: failedId, fileName: collection.list().find(item => item.id === failedId)?.name,
          ...(action === "remove" && { removeGraphId: graphId }), activationGraphId: candidate?.graphId,
          retainedGraphId: isActive() ? collection.active() : null, recovery: "retained-collection", searchFirst, withoutLevels },
        "error", candidate || owner);
    }
  }
  get("navigatorPanel").addEventListener("click", event => {
    if (!event.target.closest("[data-aig-remove-level]")) return;
    const source = readSource();
    if (!source?.levelFile) return;
    const { levelFile, ...design } = source;
    return open("aig", design, { ...currentView(), graphId: collection.active(), levelUpdate: true, removedLevel: levelFile.name });
  });
  graphSelect.addEventListener("change", () => {
    const graphId = graphSelect.value;
    graphSelect.value = collection.active() || "";
    return changeGraph(graphId, "select");
  });
  get("addAigInput").addEventListener("change", createAigCollectionFileInput({
    capacity: collection.capacity, initialView: newGraphView,
    beginImport: () => beginImport(undefined, { operation: "aig.collection.add", title: "Adding AIG graphs" }),
    finishImport, addGraphs, diagnostics, hasWorkspace: isActive
  }));

  return { collection, graphManager, addGraphs };
}
