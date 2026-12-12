import { prepareProviderSnapshotWorkspace } from "../application/provider_snapshot_workspace.js";
import { updateCompareModeControls, renderModuleChoices } from "../ui/compare_module_options.js";
import { comparePresentationPolicy } from "./netlist_presentation_scope.js";

const sides = ["left", "right"];
let sequence = 0;
const abort = () => Object.assign(new Error("Snapshot presentation was superseded"), { name: "AbortError", code: "CANCELLED" });

// Explicit legacy state commands for one atomic pair. Each source keeps its own
// document/module library; temporary computation sessions cannot replace live
// Compare sessions before all pure artifacts and both presentations are ready.
export function createProviderSnapshotView({ state, getElements, services, actions, presentation, analyze, compute, workspace: { createState, prepare, buildSide, assemble, identity } }) {
  return async function preparePair(pair, request) {
    const elements = getElements(), provider = services.getCurrentLayoutProvider();
    const previousCompare = state.compare, previousDocument = state.document;
    const key = identity.compare(provider.id);
    let installed = false;
    const current = () => request.isCurrent() && !request.signal.aborted && (installed || state.document === previousDocument &&
      state.compare === previousCompare && identity.compare(services.getCurrentLayoutProvider().id) === key);
    const check = () => { if (!current()) throw abort(); };
    check();
    const modules = Object.fromEntries(sides.map(side => [side, pair[side].document.model.modules]));
    const selected = Object.fromEntries(sides.map(side => [side, modules[side].find(module => module.name === pair[side].scope.moduleName)]));
    if (sides.some(side => !selected[side])) throw new Error("Snapshot module is unavailable");
    const options = { leftModule: selected.left, rightModule: selected.right,
      sideDocuments: Object.fromEntries(sides.map(side => [side, pair[side].document])), sideModuleLibraries: modules,
      sideArtifactIdentities: Object.fromEntries(sides.map(side => [side, { documentId: pair[side].document.documentId,
        sourceRevision: pair[side].scope.sourceRevision, sourceIdentity: pair[side].document.documentId }])),
      artifactIdentity: { sessionId: "snapshot-candidate" }, artifactCache: state.workspaceArtifactCache,
      sideTiming: Object.fromEntries(sides.map(side => [side, pair[side].timing || null])), independentTiming: true,
      occurrenceContexts: Object.fromEntries(sides.map(side => [side, pair[side].scope])),
      presentationPolicies: Object.fromEntries(sides.map(side => [side, comparePresentationPolicy(state, side)])),
      layoutProvider: provider, layoutPolicy: state.layoutPolicy, showAliases: state.showAliases,
      cellConfig: state.cellConfig, cellLibrary: services.readCellLibrary?.(), timingDisplayPolicy: state.timingDisplayPolicy,
      useFanoutHubs: state.useFanoutHubs, forceWhole: false, signal: request.signal };
    const prepared = prepare(options, compute), temporary = sides.map(side => `snapshot-candidate:${++sequence}:${side}`);
    let results;
    try {
      results = await prepareProviderSnapshotWorkspace({ execution: services.workspaceExecution, provider, signal: request.signal, isCurrent: current,
        onProgress: request.onProgress, tasks: sides.map((side, index) => ({ kind: "snapshot-workspace", side, beginComputation() {
          return services.viewSessions.create({ sessionId: temporary[index], documentId: pair[side].document.documentId,
            domainId: "netlist", unitId: selected[side].name, layoutPolicy: options.layoutPolicy,
            presentationPolicy: options.presentationPolicies[side] });
        }, run: context => buildSide({ ...options, side, module: selected[side], fullGraph: prepared.fullGraphs[side],
          compute, compareQuery: prepared.workerQueries?.[side], onProgress: context.reportProgress,
          workspaceInput: prepared.workspaceInputs[side], sideSignal: context.signal, jobId: context.jobId }) })) });
    } finally {
      for (const id of temporary) { services.workspaceJobs.cancelSession(id); services.viewSessions.close(id); }
    }
    check();
    const workspace = assemble({ prepared, results, leftModule: selected.left, rightModule: selected.right,
      analyze: (leftModule, rightModule, leftGraph, rightGraph) => analyze({ leftModule, rightModule, leftGraph, rightGraph,
        from: pair.from, to: pair.to, cellMapping: pair.cellMapping }) });
    const next = createState(previousCompare);
    Object.assign(next, { active: true, layout: previousCompare.layout, wholeRequested: false,
      leftModuleName: selected.left.name, rightModuleName: selected.right.name,
      occurrenceContexts: Object.fromEntries(sides.map(side => [side, { rootModuleName: pair[side].scope.rootModuleName,
        occurrencePath: pair[side].scope.occurrencePath }])),
      sourceBindings: Object.freeze(Object.fromEntries(sides.map(side => [side, Object.freeze({ document: pair[side].document, scope: pair[side].scope })]))),
      sideTiming: options.sideTiming,
      sideTimingLabels: Object.fromEntries(sides.map(side => [side, `rev ${pair[side].scope.sourceRevision}${pair[side].timing ? " timing" : " · no timing"}`])),
      presentationPolicies: options.presentationPolicies, ...workspace, activeSide: "left" });
    const oldSessions = Object.fromEntries(sides.map(side => [side, services.viewSessions.get(`compare:${side}`)]));
    const controls = [elements.comparePanel, elements.compareMount, elements.mount, elements.compareButton,
      elements.leftModuleSelect, elements.rightModuleSelect, elements.compareOutputSelect, elements.netlistConnectionModeSelect,
      elements.compareLayoutSelect, elements.syncCompareInput, elements.syncCompareSelectionInput, elements.syncCompareFocusInput, elements.coneDepthInput];
    const ui = controls.filter(Boolean).map(element => ({ element, hidden: element.hidden, className: element.className,
      text: element.tagName === "BUTTON" ? element.textContent : null, title: element.title, value: element.value,
      checked: element.checked, disabled: element.disabled, pressed: element.getAttribute("aria-pressed"),
      html: element.tagName === "SELECT" ? element.innerHTML : null }));
    function restore() {
      state.compare = previousCompare; installed = false;
      for (const side of sides) {
        services.viewSessions.close(`compare:${side}`);
        if (oldSessions[side]) services.viewSessions.create(oldSessions[side]);
      }
      for (const row of ui) {
        const { element } = row;
        Object.assign(element, { hidden: row.hidden, className: row.className, title: row.title, disabled: row.disabled });
        if (row.html !== null) element.innerHTML = row.html;
        if (row.text !== null) element.textContent = row.text;
        if (row.value !== undefined) element.value = row.value;
        if (row.checked !== undefined) element.checked = row.checked;
        if (row.pressed === null) element.removeAttribute("aria-pressed"); else element.setAttribute("aria-pressed", row.pressed);
      }
    }
    function commitState() {
      if (installed) return;
      try {
        state.compare = next;
        services.compareViewSessions.resetState();
        for (const side of sides) {
          services.compareViewSessions.ensure(side);
          services.compareViewSessions.importState(side, { overrides: null, viewport: { x: 0, y: 0, scale: 1 }, viewportFrame: null,
            presentationPolicy: options.presentationPolicies[side], layoutPolicy: options.layoutPolicy });
        }
        services.compareViewSessions.importQuery(services.singleViewSession.readQuery(), prepared.workspaceInputs);
        installed = true;
        updateCompareModeControls(elements, true, { ...next, connectionMode: options.presentationPolicies.left.connectionMode });
        actions.applyCompareLayout();
        renderModuleChoices(elements.leftModuleSelect, modules.left); renderModuleChoices(elements.rightModuleSelect, modules.right);
        elements.leftModuleSelect.value = selected.left.name; elements.rightModuleSelect.value = selected.right.name;
        return restore;
      } catch (error) { try { restore(); } catch { /* Preserve the original state failure. */ } throw error; }
    }
    const rect = elements.canvas.getBoundingClientRect();
    const viewportRect = { x: rect.x, y: rect.y, left: rect.left, top: rect.top,
      width: next.layout === "horizontal" ? rect.width / 2 : rect.width,
      height: next.layout === "horizontal" ? rect.height : rect.height / 2 };
    request.onProgress?.({ phase: "render", detail: "Rendering snapshots" });
    check();
    const staged = await presentation.stage(sides.map((side, index) => ({ side, target: elements[side + "Mount"],
      workspace: { graph: workspace.graphs[side], scene: workspace.scenes[side] }, viewportRect,
      viewportData: { transform: { x: 0, y: 0, scale: 1 }, viewportFrame: null },
      context: { requestId: request.requestId, jobId: results[index].context?.jobId,
        documentId: pair[side].document.documentId, documentRevision: pair[side].scope.sourceRevision,
        sessionId: `compare:${side}`, unitId: selected[side].name } })), current, undefined,
      { signal: request.signal, onProgress: request.onProgress, commitBeforeViewport: true, commitState });
    if (!staged) throw abort();
    let warning;
    return { workspace, get warning() { return warning; }, discard: () => staged.discard(), install() {
      check();
      if (!staged.install()) return false;
      try {
        services.renderGeneration.begin();
        services.workspaceJobs.cancelSession("single:primary");
        for (const side of sides) services.workspaceJobs.cancelSession(`compare:${side}`);
        next.workspaceIdentity = identity.compare(provider.id);
      } catch (error) { warning = error; }
      return true;
    } };
  };
}
