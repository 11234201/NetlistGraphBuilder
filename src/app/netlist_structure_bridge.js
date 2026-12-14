import { createWorkspaceAnalysis } from "../application/workspace_analysis.js";
import { readErrorField } from "../foundation/log_details.js";
import { createNetlistReconvergenceScope, sameNetlistReconvergenceScope } from "../domains/netlist/reconvergence_scope.js";
import { renderNetlistReconvergence, highlightNetlistReconvergence, withReconvergenceExport } from "../ui/netlist_reconvergence_panel.js";
import { demand, analysisStatus, resultPage, resultSummary } from "./structure_command_results.js";

export function createNetlistStructureBridge({ activity, panel, detail, readContext, inCompare, jobs, feature, logProcess, locate,
  readObjectSide, onTargetChange }) {
  const records = new Map(), hosts = { panel, detail };
  let side = "left", revision = 0, active = false, inspecting = null;
  const selectedSide = () => inCompare() ? side : "single";
  const objectSide = () => readObjectSide ? readObjectSide() : selectedSide();
  const paint = () => {
    const record = records.get(selectedSide());
    if (!inspecting?.selected || inspecting !== record) inspecting = null;
    renderNetlistReconvergence(hosts, record, inCompare(), selectedSide(), {
      inspecting: Boolean(inspecting), object: records.get(objectSide())
    });
  };
  function target() {
    if (!active || !inspecting?.selected || detail.hidden || panel.ownerDocument.body.classList.contains("has-domain-workspace")) return null;
    const record = inspecting;
    return { side: inCompare() ? record.side : null, resultId: record.selected,
      viewScopeId: record.analysisScopeId, locate: () => locateResult(record) };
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
      const { context } = record;
      try { logProcess("error", "graph", "Could not highlight reconvergence paths", {
        error, operation: "reconvergence.present", code: "reconvergence.presentation.failed",
        domainId: "netlist", side: record.side, sessionId: context.sessionId,
        documentId: context.document.documentId, documentRevision: context.document.sourceRevision,
        unitId: context.unitId, viewScopeId: record.analysisScopeId, resultId: record.selected,
        recovery: "keep-workspace"
      }); } catch { /* Diagnostics cannot interrupt the committed view. */ }
    }
  }
  function update(record) {
    const data = record.manager.read().data;
    if (data !== record.data) {
      record.data = data;
      record.related = new Map();
      for (const result of data?.reconvergence.results || []) {
        const members = new Set(result.paths.flatMap((path) => path.nodeIds.map((id) => record.scope.displayNodes.get(id).id)));
        for (const id of members) {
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
    if (panel.ownerDocument.body.classList.contains("has-domain-workspace")) { reset(); return; }
    active ||= !panel.hidden;
    if (!active) return;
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
        record = { side: id, selected: null, nodeId: null, data: null };
        record.manager = createWorkspaceAnalysis({ activity, jobs, logProcess, onChange: () => update(record) });
        records.set(id, record);
      }
      const previous = record.context;
      if (previous?.document === context.document && previous.graph === context.graph &&
          previous.fullGraph === context.fullGraph && previous.unitKey === context.unitKey) {
        if (mounted === context.mount) present(record, mounted);
        continue;
      }
      record.context = context;
      try {
        const scope = createNetlistReconvergenceScope(context.fullGraph, context.graph);
        const same = sameNetlistReconvergenceScope(record.scope, scope) && previous?.document === context.document &&
          previous.unitKey === context.unitKey && previous.graph.view?.mode === context.graph.view?.mode;
        record.scope = scope; record.scopeError = null;
        if (same) { present(record); continue; }
        Object.assign(record, { selected: null, nodeId: context.selectedNode(), pageIndex: 0,
          detailPage: 0, relatedPage: 0, pathPage: [0, 0], data: null, related: null });
        const analysisScopeId = id + ":" + ++revision;
        record.analysisScopeId = analysisScopeId;
        record.manager.bind({ document: context.document, unitId: context.unitId, sessionId: context.sessionId,
          side: id, analysisScopeId, analysisModel: scope.model, analysisNodeCount: scope.visibleCount,
          analysisEdgeCount: scope.visibleEdgeCount, feature });
      } catch (error) {
        dispose(record); record.scope = null;
        try { logProcess("error", "graph", "Could not prepare visible logic for reconvergence", {
          error, operation: "reconvergence.scope", code: "reconvergence.scope.failed", side: id,
          sessionId: context.sessionId, documentId: context.document.documentId, unitId: context.unitId
        }); } catch { /* Keep the view usable when diagnostics are unavailable. */ }
        record.scopeError = error.message;
      }
    }
    paint();
  }
  function reset() {
    for (const record of records.values()) dispose(record);
    records.clear(); active = false; inspecting = null; detail.replaceChildren();
    if (detail.dataset) delete detail.dataset.resultKey;
  }
  function locateResult(record) {
    const result = record.data?.reconvergence.results.find(item => item.id === record.selected);
    if (!result) return;
    const members = new Set(result.paths.flatMap(path => path.nodeIds.map(id => record.scope.displayNodes.get(id).id)));
    let x = Infinity, y = Infinity, right = -Infinity, bottom = -Infinity;
    for (const node of record.context.graph.nodes) {
      if (!members.has(node.id)) continue;
      x = Math.min(x, node.x); y = Math.min(y, node.y);
      right = Math.max(right, node.x + node.width); bottom = Math.max(bottom, node.y + node.height);
    }
    if (Number.isFinite(x)) locate(record.side, { x, y, width: right - x, height: bottom - y });
  }
  function selectResult(record, item, fromCommand = false) {
    inspecting = record;
    const reuse = record.selected === item.id && ["complete", "partial"].includes(record.manager.read().detailStatus);
    if (record.selected !== item.id) Object.assign(record, { selected: item.id, detailPage: 0, pathPage: [0, 0] });
    if (reuse) paint();
    const pending = reuse || record.manager.detail(item, fromCommand);
    panel.dispatchEvent(new Event("recon-result-selected"));
    return pending;
  }
  function perform(data) {
    const action = data.reconAction;
    if (["left", "right"].includes(action)) { side = action; paint(); return; }
    const record = records.get(selectedSide());
    if (action === "retry-scope" && record?.scopeError) { record.context = null; refresh(); return; }
    if (!record?.scope) return;
    const results = record.manager.read().data?.reconvergence.results || [];
    const newId = data.reconResult;
    if (newId) {
      const result = results.find((item) => item.id === newId);
      if (!result) return;
      selectResult(record, result);
      return;
    }
    if (action === "cancel") record.manager.cancel();
    else if (action === "back") {
      inspecting = null; paint();
      panel.dispatchEvent(new Event("recon-return"));
    }
    else if (action === "run") { record.selected = null; record.manager.run(); }
    else if (action === "clear") { record.selected = null; record.manager.detail(null); }
    else if (action === "retry-detail") record.manager.detail(results.find((item) => item.id === record.selected));
    else if (action === "locate") locateResult(record);
    else if (action) {
      const delta = action.endsWith("+") ? 1 : -1, key = action.slice(0, -1);
      if (key === "path0" || key === "path1") record.pathPage[Number(key.at(-1))] += delta;
      else {
        const field = { list: "pageIndex", detail: "detailPage", related: "relatedPage" }[key];
        if (field) record[field] += delta;
      }
      paint();
    }
  }
  function click(event) {
    const target = event.target.closest?.("button");
    if (!target || target.disabled) return;
    if (detail.contains?.(target) && !inspecting && inCompare() && objectSide()) {
      if (target.dataset.reconResult) side = objectSide();
      else if (["related+", "related-"].includes(target.dataset.reconAction)) {
        records.get(objectSide()).relatedPage += target.dataset.reconAction === "related+" ? 1 : -1;
        paint(); return;
      }
    }
    if (target.dataset.reconAction !== "locate") return perform(target.dataset);
    const record = records.get(selectedSide());
    try { perform(target.dataset); }
    catch (error) {
      if (readErrorField(error, "name") === "AbortError") return;
      const { context } = record;
      try { logProcess("error", "navigation", "Could not locate reconvergence paths", {
        error, operation: "reconvergence.locate", code: "reconvergence.locate.failed", side: record.side,
        domainId: "netlist", sessionId: context.sessionId, documentId: context.document.documentId,
        documentRevision: context.document.sourceRevision, unitId: context.unitId,
        viewScopeId: record.analysisScopeId, resultId: record.selected
      }); } catch { /* Leave the selection available for retry. */ }
    }
  }
  async function command({name,args,opts}) {
    if (opts.side) {
      demand(inCompare(), "INVALID_SIDE", "Only Compare has analysis sides");
      side = opts.side === "A" ? "left" : "right";
    }
    active = true;
    refresh();
    const id = selectedSide();
    const record = demand(records.get(id),"NO_DOCUMENT","Open a committed graph first");
    if (name === "analysis retry" && args[0] === "scope") {
      demand(record.scopeError, "INVALID_STATE", "The current scope has no failure to retry");
      record.context = null; record.scopeError = null; refresh();
    }
    demand(record.scope && !record.scopeError, "SCOPE_UNAVAILABLE", record.scopeError || "No analysis scope");
    const analysisScopeId = record.analysisScopeId;
    const status = () => analysisStatus(record.manager.read(),record.context.unitId,record.selected);
    const results = () => record.manager.read().data?.reconvergence?.results || [];
    const selected = value => demand(results().find(item => item.id === value), "OBJECT_NOT_FOUND","Unknown reconvergence result");
    async function waitForWork(promise) {
      const completed = await promise;
      demand(records.get(id) === record && record.scope && record.analysisScopeId === analysisScopeId,
        "STALE_DOCUMENT","Analysis scope changed");
      demand(completed,"CANCELLED","Structure job superseded");
    }
    const page = Number(opts["page-number"] || 1);
    switch (name) {
      case "ui page": {
        const group = args[0].slice("analysis-".length), targetPage = Number(args[1]) - 1;
        const field = {list:"pageIndex",detail:"detailPage",related:"relatedPage"}[group];
        if (group === "path0" || group === "path1") record.pathPage[Number(group.at(-1))] = targetPage;
        else record[demand(field,"INVALID_ARGUMENT","Unknown analysis pager")] = targetPage;
        paint(); return {list:args[0],page:targetPage + 1};
      }
      case "analysis status": return status();
      case "analysis run":
        record.selected = null; await waitForWork(record.manager.run(true));
        return {...status(),partial:status().status === "partial"};
      case "analysis cancel": record.manager.cancel(); return status();
      case "analysis retry":
        if (args[0] === "detail") await waitForWork(record.manager.detail(selected(record.selected),true));
        else if (args[0] === "scope") await waitForWork(record.manager.run(true));
        else throw Object.assign(new Error("Choose scope or detail"), {code:"INVALID_ARGUMENT"});
        return status();
      case "analysis results": {
        demand(args[0] === "reconvergence" && (!opts.type || opts.type === "all"), "UNAVAILABLE","Netlist supports reconvergence results");
        const value = resultPage(results(),page,12);
        record.pageIndex = page - 1; paint();
        return {...value,entries:value.entries.map(resultSummary)};
      }
      case "analysis select":
      case "analysis detail": {
        const item = selected(args[0]);
        const section = opts.section || "summary";
        demand(["summary","path-a","path-b","union"].includes(section),"INVALID_ARGUMENT","Unknown detail section");
        if (section === "summary") demand(page === 1,"PAGE_OUT_OF_RANGE","Summary has one page");
        await waitForWork(selectResult(record, item, true));
        demand(record.selected === item.id && ["complete","partial"].includes(record.manager.read().detailStatus),
          "CANCELLED","Structure detail superseded");
        if (name === "analysis select" || !opts.section || opts.section === "summary") return resultSummary(item);
        const branch = {"path-a":0,"path-b":1}[opts.section];
        demand(branch !== undefined || opts.section === "union","INVALID_ARGUMENT","Unknown detail section");
        const path = branch === undefined ? record.manager.read().detail : item.paths[branch];
        const scope = record.scope;
        const value = resultPage((path?.edgeIds || []).filter(key => scope.displayEdges.has(key)),page,12);
        if (branch === undefined) record.detailPage = page - 1;
        else record.pathPage[branch] = page - 1;
        const entries = value.entries.map(id => {
          const wire = scope.displayEdges.get(id);
          return {...wire,analysisEdgeId:id,routed:!scope.unrouted.has(wire.net)};
        });
        paint(); return {id:item.id,section:opts.section,...value,entries};
      }
      case "analysis related": {
        const scope = record.scope;
        demand(!opts.kind || opts.kind === "reconvergence","UNAVAILABLE","Netlist supports reconvergence results");
        const key = args[0], item = results().find(result => result.id === key);
        demand(item || record.context.graph.nodes.some(node => node.id === key),"OBJECT_NOT_FOUND","Unknown netlist node or result");
        const ids = item ? item.paths.flatMap(path => path.nodeIds.map(node => scope.displayNodes.get(node).id)) : [key];
        const values = [...new Set(ids.flatMap(node => record.related?.get(node) || []))].filter(result => result !== item);
        const value = resultPage(values,page,12);
        if (!item && record.nodeId === key) { record.relatedPage = page - 1; paint(); }
        return {...value,entries:value.entries.map(resultSummary)};
      }
      case "analysis locate": selected(record.selected); perform({reconAction:"locate"}); return status();
      case "analysis clear": perform({reconAction:"clear"}); return status();
    }
  }
  panel.addEventListener("click", click); detail.addEventListener("click", click);
  panel.addEventListener("recon-target-change", () => onTargetChange?.());
  let domainActive = panel.ownerDocument.body.classList.contains("has-domain-workspace");
  const observer = new MutationObserver((changes) => {
    const next = panel.ownerDocument.body.classList.contains("has-domain-workspace");
    if (domainActive === next && changes.every((change) => change.target !== panel)) return;
    domainActive = next; refresh();
  });
  observer.observe(panel, { attributes: true, attributeFilter: ["hidden"] });
  // A domain switch also changes the body class; inspector state belongs to
  // the visible domain, even when the Navigator was already on another tab.
  observer.observe(panel.ownerDocument.body, { attributes: true, attributeFilter: ["class"] });
  refresh();
  return { refresh, command, target, exportScene(scene, id) {
    const record = records.get(id || "single");
    return active && record?.selected ? withReconvergenceExport(scene, record) : scene;
  }, inspect(id, nodeId) {
    if (!active) return;
    inspecting = null;
    if (id && inCompare()) side = id;
    const record = records.get(selectedSide());
    if (record && record.nodeId !== nodeId) { record.nodeId = nodeId; record.relatedPage = 0; }
    paint();
  } };
}
