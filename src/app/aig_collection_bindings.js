import { createAigCollection } from "./aig_collection.js";
import { createAigGraphManager } from "../ui/aig_graph_manager.js";
import { createAigFileInput, createAigCollectionFileInput } from "./aig_source_actions.js";
import { openAigExample } from "./aig_example.js";

export function bindAigCollection({ document, registry, get, diagnostics, setStatus, importRequests,
  isActive, canStartAigCollection, readSource, currentView, persist, beginImport, finishImport, readTask,
  open, retainGraphs }) {
  const graphSelect = get("aigGraphSelect");
  const collection = createAigCollection({
    validate: (input, request) => registry.require("aig").validateSource(input, {
      signal: request.signal, onProgress: readTask()?.update
    }),
    activate: async (input, restore, request) => {
      const result = await open("aig", input, restore, beginImport(request), () => {});
      if (!result) throw new DOMException("AIG import superseded", "AbortError");
    },
    render(list, active) {
      retainGraphs(list, active);
      graphManager.refresh(list);
      graphSelect.replaceChildren(...list.map((item) => new Option(item.name + " (" + item.id + ")", item.id)));
      graphSelect.hidden = list.length < 2;
      graphSelect.value = active || "";
      graphSelect.title = graphSelect.selectedOptions[0]?.textContent || "";
    }
  });
  const graphManager = createAigGraphManager({ document, read: collection.summary,
    choose: (id, recovering, searchFirst) => changeGraph(id, recovering ? "recover" : "select", searchFirst),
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
  async function changeGraph(graphId, action, searchFirst) {
    const request = importRequests.begin();
    const owner = diagnostics.context();
    try {
      if (action === "recover") await collection.recover(graphId, request, searchFirst);
      else if (action === "remove") {
        await collection.remove(graphId, request);
        if (!request.isCurrent()) return;
        persist();
        setStatus(`Removed ${graphId} · ${collection.list().length} AIG graph(s) remaining`);
      } else await collection.switchTo(graphId, request);
    } catch (error) {
      if (!request.isCurrent() || error?.name === "AbortError") return;
      if (action !== "remove") graphManager.markFailed(graphId);
      diagnostics.failure(error, action === "recover" ? "persistence" : "navigation", "aig.collection." + action,
        { graphId, fileName: collection.list().find(item => item.id === graphId)?.name,
          recovery: "retained-collection", searchFirst }, "error", owner);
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
