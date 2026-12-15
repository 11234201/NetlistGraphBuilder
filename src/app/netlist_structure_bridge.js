import { createWorkspaceAnalysis } from "../application/workspace_analysis.js";
import { readErrorField } from "../foundation/log_details.js";
import { createNetlistReconvergenceScope, sameNetlistReconvergenceScope } from "../domains/netlist/reconvergence_scope.js";
import { renderNetlistReconvergence, highlightNetlistReconvergence, withReconvergenceExport,
  NETLIST_ANALYSIS_PAGE_SIZE as pageSize } from "../ui/netlist_reconvergence_panel.js";
import { analysisBounds, analysisPageOf, hasAnalysisResults } from "../ui/analysis_display.js";
import { visibleNodes } from "./show_path_context.js";
import { positionReconvergence } from "../ui/reconvergence_lists.js";
import { demand, analysisStatus, resultPage, resultSummary } from "./structure_command_results.js";

const initialPages = (related = 0) => ({ list: 0, related, path0: 0, path1: 0, detail: 0 });
const findResult = (record, id) => record.results?.find(item => item.id === id);
const selectedPage = record => analysisPageOf(record.results, record.selected, pageSize);

function witnessNodes(scope, result) {
  return new Set(result.paths.flatMap(path => path.nodeIds.map(id => scope.displayNodes.get(id).id)));
}

export function createNetlistStructureBridge({ activity, panel, detail, readContext, inCompare, jobs, feature, logProcess, locate,
  readObjectSide, onTargetChange }) {
  const records = new Map(), hosts = { panel, detail };
  const { body, defaultView } = panel.ownerDocument;
  const otherDomain = () => body.classList.contains("has-domain-workspace");
  let side = "left", revision = 0, active = false, inspecting = null;
  const selectedSide = () => inCompare() ? side : "single";
  const objectSide = readObjectSide || selectedSide;
  const paint = () => {
    const id = selectedSide(), record = records.get(id);
    if (!inspecting?.selected || inspecting !== record) inspecting = null;
    renderNetlistReconvergence(hosts, record, inCompare(), id, {
      inspecting: Boolean(inspecting), object: records.get(objectSide())
    });
  };
  function target() {
    if (!active || !inspecting?.selected || detail.hidden || otherDomain()) return null;
    const record = inspecting;
    return { side: inCompare() ? record.side : null, resultId: record.selected,
      viewScopeId: record.analysisScopeId, locate: () => locateResult(record) };
  }
  function report(record, error, action, message, fields) {
    const { context, side, analysisScopeId, selected } = record;
    const operation = "reconvergence." + action;
    try { logProcess("error", action === "locate" ? "navigation" : "graph", message, {
      ...fields, error, operation, code: action === "present" ? "reconvergence.presentation.failed" : operation + ".failed",
      domainId: "netlist", side, sessionId: context.sessionId, unitId: context.unitId,
      documentId: context.document.documentId, documentRevision: context.document.sourceRevision,
      viewScopeId: analysisScopeId, resultId: selected, recovery: "keep-workspace"
    }); } catch { /* Diagnostics cannot interrupt the committed view. */ }
  }
  function present(record, mount = record.context?.mount) {
    // A host can fail after accepting groups or applying SVG roles. Keep
    // clearing those marks until the host acknowledges an empty selection.
    if (!record.selected && !record.highlighted && !record.presentationFailure) return;
    try {
      highlightNetlistReconvergence(mount, record);
      record.presentationFailure = null;
      record.highlighted = Boolean(record.selected);
    } catch (error) {
      // Analysis remains valid when a presentation host fails. Repeated refreshes
      // of the same failed result must not flood the log or relabel it as a job failure.
      if (record.presentationFailure?.mount === mount && record.presentationFailure.selected === record.selected) return;
      record.presentationFailure = { mount, selected: record.selected };
      report(record, error, "present", "Could not highlight reconvergence paths");
    }
  }
  function update(record, { data }) {
    const results = data?.reconvergence.results;
    if (results !== record.results) {
      record.results = results;
      record.related = new Map();
      for (const result of results || []) {
        for (const id of witnessNodes(record.scope, result)) {
          if (!record.related.has(id)) record.related.set(id, []);
          record.related.get(id).push(result);
        }
      }
    }
    present(record);
    if (record.side === selectedSide() || record.side === objectSide()) paint();
  }
  function dispose(record) {
    record.selected = null;
    present(record);
    record.manager.dispose();
  }
  function refresh(mounted = null) {
    if (otherDomain()) { reset(); return; }
    active ||= !panel.hidden;
    if (!active) {
      if (!detail.firstChild) detail.textContent = "Reconvergence not started. Open Navigator → Analysis to analyze the visible view.";
      return;
    }
    const sides = inCompare() ? ["left", "right"] : ["single"];
    for (const [id, record] of records) if (!sides.includes(id)) {
      dispose(record); records.delete(id);
    }
    for (const id of sides) {
      const context = readContext(id);
      let record = records.get(id);
      if (!context?.graph?.nodes.length || !context.fullGraph || !context.document || !context.sessionReady) {
        if (record) { dispose(record); records.delete(id); }
        continue;
      }
      if (!record) {
        record = { side: id, selected: null, nodeId: null };
        record.onListError = ({ error, ref, start, end }) => {
          if (records.get(id) === record) report(record, error, "list", "Could not display analysis rows", { ref, start, end });
        };
        record.manager = createWorkspaceAnalysis({ activity, jobs, logProcess, onChange: state => update(record, state) });
        records.set(id, record);
      }
      const previous = record.context;
      const sameUnit = previous?.document === context.document && previous.unitKey === context.unitKey;
      if (sameUnit && previous.graph === context.graph && previous.fullGraph === context.fullGraph) {
        if (mounted === context.mount) present(record, mounted);
        continue;
      }
      record.context = context;
      try {
        const scope = createNetlistReconvergenceScope(context.fullGraph, context.graph);
        const same = sameUnit && previous.graph.view?.mode === context.graph.view?.mode &&
          sameNetlistReconvergenceScope(record.scope, scope);
        record.scope = scope; record.scopeError = null;
        if (same) { present(record); continue; }
        Object.assign(record, { selected: null, nodeId: context.selectedNode(), pages: initialPages(), listStates: {} });
        const analysisScopeId = id + ":" + ++revision;
        record.analysisScopeId = analysisScopeId;
        record.manager.bind({ document: context.document, unitId: context.unitId, sessionId: context.sessionId,
          side: id, analysisScopeId, analysisModel: scope.model, analysisNodeCount: scope.visibleCount,
          analysisEdgeCount: scope.visibleEdgeCount, feature });
      } catch (error) {
        dispose(record);
        Object.assign(record, { scope: null, analysisScopeId: null, results: null, related: null, scopeError: error.message });
        report(record, error, "scope", "Could not prepare visible logic for reconvergence");
      }
    }
    paint();
  }
  function reset() {
    for (const record of records.values()) dispose(record);
    records.clear(); active = false; inspecting = null; detail.replaceChildren();
    delete detail.dataset.resultKey;
  }
  function locateResult(record, result = findResult(record, record.selected)) {
    if (!result) return;
    const bounds = analysisBounds(witnessNodes(record.scope, result), visibleNodes(record.context.graph));
    if (bounds) locate(record.side, bounds);
  }
  function changePage(record, group, page) {
    demand(Object.hasOwn(record.pages, group), "INVALID_ARGUMENT", "Unknown analysis pager");
    record.pages[group] = page;
    if (group === "detail") record.expanded = true;
    paint();
    if (record.side === (group === "related" ? objectSide() : selectedSide())) {
      positionReconvergence(group === "list" ? panel : detail, group, page * pageSize);
    }
  }
  function selectResult(record, item, { command = false, witness, page, related } = {}) {
    if (inCompare()) side = record.side;
    inspecting = record;
    const same = record.selected === item.id;
    if (!same) {
      const { list, related: source } = record.listStates || {};
      Object.assign(record, { selected: item.id, expanded: false, pages: initialPages(record.pages.related),
        listStates: { list, related: source } });
    }
    record.pages.list = selectedPage(record);
    if (witness) record.pages[witness] = page;
    const reuse = same && (Boolean(witness) || hasAnalysisResults(record.manager.read().detailStatus));
    if (reuse) paint();
    const pending = reuse || record.manager.detail(item, command);
    if (command || related || witness) positionReconvergence(panel, "list", record.results.indexOf(item));
    panel.dispatchEvent(new Event("analysis-open"));
    if (witness) positionReconvergence(detail, witness, page * pageSize);
    return pending;
  }
  function click(event) {
    const target = event.target.closest("button");
    if (!target || target.disabled) return;
    const { reconAction: action, reconResult: newId } = target.dataset;
    if (["left", "right"].includes(action)) { side = action; paint(); return; }
    const related = newId ? detail.contains(target) : action?.startsWith("related");
    const record = records.get(related ? objectSide() : selectedSide());
    if (action === "retry-scope" && record?.scopeError) { record.context = null; refresh(); return; }
    if (!record?.scope) return;
    if (newId) {
      const result = findResult(record, newId);
      if (result) selectResult(record, result, { related });
      return;
    }
    if (action === "cancel") record.manager.cancel();
    else if (action === "back") {
      inspecting = null; paint();
      panel.dispatchEvent(new Event("analysis-return"));
    }
    else if (action === "run") run(record);
    else if (action === "toggle-union") { record.expanded = !record.expanded; paint(); }
    else if (action === "clear") {
      const foreground = inspecting === record;
      clear(record);
      if (foreground) panel.dispatchEvent(new Event("analysis-clear"));
    }
    else if (action === "retry-detail") record.manager.detail(findResult(record, record.selected));
    else if (action === "locate") {
      try { locateResult(record); }
      catch (error) {
        if (readErrorField(error, "name") !== "AbortError") report(record, error, "locate", "Could not locate reconvergence paths");
      }
    }
  }
  function clear(record) {
    record.selected = null;
    record.manager.detail(null);
  }
  function run(record, fromCommand = false) {
    Object.assign(record, { selected: null, pages: initialPages(), listStates: {} });
    return record.manager.run(fromCommand);
  }
  async function command({name,args,opts}) {
    if (opts.side) demand(inCompare(), "INVALID_SIDE", "Only Compare has analysis sides");
    active = true;
    refresh();
    const id = name === "ui page" && args[0] === "analysis-related" ? objectSide()
      : ({ A: "left", B: "right" })[opts.side] || selectedSide();
    const record = demand(records.get(id),"NO_DOCUMENT","Open a committed graph first");
    if (name === "analysis retry" && args[0] === "scope") {
      demand(record.scopeError, "INVALID_STATE", "The current scope has no failure to retry");
      record.context = null; refresh();
    }
    demand(record.scope && !record.scopeError, "SCOPE_UNAVAILABLE", record.scopeError || "No analysis scope");
    const analysisScopeId = record.analysisScopeId;
    const status = () => analysisStatus(record.manager.read(),record.context.unitId,record.selected);
    const selected = value => demand(findResult(record, value), "OBJECT_NOT_FOUND","Unknown reconvergence result");
    async function waitForWork(promise) {
      const completed = await promise;
      demand(records.get(id) === record && record.scope && record.analysisScopeId === analysisScopeId,
        "STALE_DOCUMENT","Analysis scope changed");
      demand(completed,"CANCELLED","Structure job superseded");
    }
    const page = Number(opts["page-number"] || 1);
    function summaries(results, group) {
      const value = resultPage(results, page, pageSize);
      if (group) changePage(record, group, page - 1);
      return { ...value, entries: value.entries.map(resultSummary) };
    }
    switch (name) {
      case "ui page": {
        const group = args[0].slice("analysis-".length), targetPage = Number(args[1]) - 1;
        changePage(record, group, targetPage);
        return {list:args[0],page:targetPage + 1};
      }
      case "analysis status": return status();
      case "analysis run": {
        await waitForWork(run(record, true));
        const result = status();
        return { ...result, partial: result.status === "partial" };
      }
      case "analysis cancel": record.manager.cancel(); return status();
      case "analysis retry":
        if (args[0] === "detail") await waitForWork(record.manager.detail(selected(record.selected),true));
        else if (args[0] === "scope") await waitForWork(record.manager.run(true));
        else throw Object.assign(new Error("Choose scope or detail"), {code:"INVALID_ARGUMENT"});
        return status();
      case "analysis results": {
        demand(args[0] === "reconvergence" && (!opts.type || opts.type === "all"), "UNAVAILABLE","Netlist supports reconvergence results");
        return summaries(record.results || [], "list");
      }
      case "analysis select":
      case "analysis detail": {
        const item = selected(args[0]);
        const section = opts.section || "summary";
        demand(["summary","path-a","path-b","union"].includes(section),"INVALID_ARGUMENT","Unknown detail section");
        if (section === "summary") demand(page === 1,"PAGE_OUT_OF_RANGE","Summary has one page");
        const branch = {"path-a":0,"path-b":1}[section];
        const scope = record.scope;
        const readEdges = path => resultPage(path.edgeIds.filter(key => scope.displayEdges.has(key)), page, pageSize);
        const knownPath = item.paths[branch] || (section === "union" && record.selected === item.id && record.manager.read().detail);
        const knownPage = knownPath && readEdges(knownPath);
        if (branch !== undefined && name === "analysis detail") {
          // A witness is available even while the independent union job is pending or failed.
          selectResult(record, item, { witness: "path" + branch, page: page - 1 });
        } else {
          await waitForWork(selectResult(record, item, { command: true }));
          demand(record.selected === item.id && hasAnalysisResults(record.manager.read().detailStatus),
            "CANCELLED","Structure detail superseded");
        }
        if (name === "analysis select" || section === "summary") return resultSummary(item);
        const value = knownPage || readEdges(record.manager.read().detail);
        if (section === "union") changePage(record, "detail", page - 1);
        const entries = value.entries.map(id => {
          const wire = scope.displayEdges.get(id);
          return {...wire,analysisEdgeId:id,routed:!scope.unrouted.has(wire.net)};
        });
        return {id:item.id,section,...value,entries};
      }
      case "analysis related": {
        demand(!opts.kind || opts.kind === "reconvergence","UNAVAILABLE","Netlist supports reconvergence results");
        const key = args[0], item = findResult(record, key);
        if (!item) {
          demand(visibleNodes(record.context.graph).has(key),"OBJECT_NOT_FOUND","Unknown netlist node or result");
          return summaries(record.related?.get(key) || [], record.nodeId === key && "related");
        }
        const related = new Set();
        for (const id of witnessNodes(record.scope, item)) {
          for (const result of record.related.get(id)) related.add(result);
        }
        related.delete(item);
        return summaries([...related]);
      }
      case "analysis locate": locateResult(record, selected(record.selected)); return status();
      case "analysis clear": clear(record); return status();
    }
  }
  panel.addEventListener("click", click); detail.addEventListener("click", click);
  panel.addEventListener("recon-target-change", () => onTargetChange?.());
  let domainActive = otherDomain();
  const observer = new defaultView.MutationObserver((changes) => {
    const next = otherDomain();
    if (domainActive === next && changes.every((change) => change.target !== panel)) return;
    domainActive = next; refresh();
  });
  observer.observe(panel, { attributes: true, attributeFilter: ["hidden"] });
  // A domain switch also changes the body class; inspector state belongs to
  // the visible domain, even when the Navigator was already on another tab.
  observer.observe(body, { attributes: true, attributeFilter: ["class"] });
  refresh();
  return { refresh, command, target, exportScene(scene, id) {
    const record = records.get(id || "single");
    return active && record?.selected ? withReconvergenceExport(scene, record) : scene;
  }, inspect(id, nodeId) {
    if (!active) return;
    inspecting = null;
    if (id && inCompare()) side = id;
    const record = records.get(selectedSide());
    if (record?.scope && record.nodeId !== nodeId) {
      record.nodeId = nodeId;
      record.pages.related = 0;
      delete record.listStates?.related;
    }
    paint();
  } };
}
