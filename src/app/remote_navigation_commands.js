import { getCompareNodeName } from "../domains/netlist/compare_objects.js";
import { displayedPartialPort, isHiddenOutputRange, sameOccurrencePath } from "../domains/netlist/graph_object_refs.js";
import { hasHierarchyImplementation } from "../domains/netlist/netlist_presentation_policy.js";
import { createLayoutCommands } from "./remote_layout_commands.js";
import { runViewportCommand } from "./remote_viewport_commands.js";
import { createRemoteAigNavigation } from "./remote_aig_navigation.js";
import { compactAigRow } from "./aig_command_rows.js";
import { checkScope, hierarchyRows, invalid, number, objectRecord, reference, resolveNetlistObject,
  resolveNetlistSelection } from "./remote_object_queries.js";
import { sameOccurrence } from "./inspection_targets.js";
import { readRemoteInspection, resolveInspectionFollow } from "./remote_netlist_inspection.js";
import { DISABLED_DEBUG_EDITING } from "./debug_editing.js";
import { parseFocusDepths, parseOccurrence } from "../contracts/remote_navigation.js";
import { hasUniqueParent } from "./moduleNavigation.js";
import { isSearchTargetInPath, isSearchTargetPositioned } from "./searchLocatePolicy.js";

const scoped = new Set(["hierarchy enter","search open","selection set","selection get","selection clear","selection zoom",
  "inspect show","inspect connections","inspect follow","inspect tooltip","inspect copy","focus list","focus add","focus replace",
  "focus activate","focus remove","focus clear","viewport get","viewport pan","viewport zoom","adjust move","adjust size","adjust reset-size",
  "adjust property","adjust reset-properties","adjust pin","adjust reset-pins","net route"]);
const groups = new Set(["hierarchy","search","selection","inspect","view","focus","viewport","history",
  "display","layout","adjust","net"]);
export function createNavigationCommands(services) {
  const {read, actions:a, hierarchy, domainWorkbench, renderCompletion, elements, readAnalysisTarget = () => null} = services;
  const run = operation => renderCompletion.run(operation);
  const layout = createLayoutCommands(services);
  const aigCommands = createRemoteAigNavigation(domainWorkbench);
  let searches = [];
  function matchingHits(key, selectedSide) {
    const matches = searches.filter(item => item.id === key || item.legacyId === key);
    const preferred = matches.filter(item => !item.side || item.side === selectedSide);
    return preferred.length ? preferred : matches;
  }
  function uniqueHit(key, selectedSide) {
    if (typeof key !== "string") return key;
    const matches = matchingHits(key, selectedSide);
    if (matches.length > 1) throw invalid("AMBIGUOUS_OBJECT",
      "Ambiguous search ID. Use a unique ID or the complete result from search find.",
      { candidates: matches.map(item => item.id) });
    return matches[0];
  }
  function select(view,item,record = true) {
    if (!view.side) {
      if (!item.node) return a.setSelectedNet(item.name, record);
      if (item.sourceProjection) return a.setSelectedNode(item.id, record, { objectRef: item.objectRef });
      return a.setSelectedNode(item.id, record);
    }
    const kind = !item.node ? "net" : item.node.kind === "cell" ? "cell" : "port";
    if (item.sourceProjection || item.displayProjection) {
      const displayKind = item.node && !item.sourceProjection ? "cross-path" : kind;
      return a.selectCompareObject(displayKind, item.node?.id || item.name, false, view.side, record,
        { localOnly: true, ...(item.sourceProjection && { objectRef: item.objectRef }) });
    }
    return a.selectCompareObject(kind, item.node ? getCompareNodeName(item.node) : item.name, false, view.side, record);
  }
  function currentSelection(view) {
    if (!view.selected) return null;
    const ref = view.selectedRef;
    if (displayedPartialPort(view.graph, ref)) {
      return objectRecord(view, resolveNetlistObject(view, ref, { inspectPorts: true }));
    }
    const item = resolveNetlistSelection(view, ref?.terminalId && view.graph?.view?.providerTrace
      ? { id: view.selected, objectRef: ref } : view.selected);
    const record = objectRecord(view, item);
    if (ref?.terminalId && !item.objectRef) record.objectRef = ref;
    return record;
  }
  function roots(view,filter = "") {
    const matches = String(filter).toLocaleLowerCase();
    return {roots:view.roots.filter(id => id.toLocaleLowerCase().includes(matches)),active:view.activeRoot,
      mode:view.mode,fanin:view.fanin,fanout:view.fanout};
  }
  return async function execute(job) {
    const {name,args,opts} = job, [group,action] = name.split(" ");
    if (!groups.has(group) && name !== "golden save" || name === "net route" && !services.netRouting) return;
    if (group === "adjust") (services.debugEditing || DISABLED_DEBUG_EDITING).requireEnabled();
    const activeAig = domainWorkbench.navigation.read();
    const zoomResult = !activeAig && name === "selection zoom" ? readAnalysisTarget() : null;
    let side = ({A:"left",B:"right"})[opts.side] || zoomResult?.side;
    let view = activeAig || read(side);
    if (opts.side && !view.compare) throw invalid("INVALID_SIDE","Only a Compare page accepts a side");
    if (zoomResult) {
      if (side !== zoomResult.side) throw invalid("NO_SELECTION","The current analysis result belongs to the other side");
      await run(() => zoomResult.locate());
      return {selection:null,tabs:["analysis"]};
    }
    const searchKey = name === "search open" ? reference(args[0]) : null;
    if (name === "search open" && view.compare && !side && !view.selectedSide) {
      // Search-first may not have a selectable object on either side. An ID
      // shared by both sides still needs an explicit hit or an active side.
      const matches = typeof searchKey === "string" ? matchingHits(searchKey) : [searchKey];
      if (matches.length === 1) side = ({ A: "left", B: "right" })[matches[0]?.side];
      if (side) view = read(side);
    }
    if (view.compare && scoped.has(name) && !side && !view.selectedSide)
      throw invalid("SIDE_REQUIRED","Choose side A or B",{candidates:["A","B"]});
    if (name === "search find") {
      if (opts.compact) {
        if (!activeAig) throw invalid("DOMAIN_MISMATCH","Compact search requires an AIG workspace");
        const page = Number(opts["page-number"] ?? 1), pageSize = 100;
        if (!Number.isSafeInteger(page) || page < 1) throw invalid("INVALID_ARGUMENT","Invalid search page");
        const window = domainWorkbench.search(null, args[0], { window:true });
        const start = (page - 1) * pageSize;
        if (page > 1 && start >= window.length) throw invalid("PAGE_OUT_OF_RANGE","Search page is out of range");
        searches = Array.from({ length:Math.min(pageSize, window.length - start) },
          (_, i) => compactAigRow(window.at(start + i), view));
        return { page, pageSize, total:window.length, entries:searches };
      }
      if (opts["page-number"] !== undefined) throw invalid("INVALID_ARGUMENT","Search paging requires --compact");
      searches = (await services.search(args[0])).map(hit => ({...hit,
        documentId:view.compare ? hit.documentId || hit.objectRef?.documentId || view.documentId : view.documentId,
        sourceRevision:view.compare ? hit.sourceRevision ?? view.sourceRevision : view.sourceRevision,
        ...(hit.side ? {side:({left:"A",right:"B"})[hit.side] || hit.side} : {}),
        ...(activeAig && {graphId:view.graphId})}));
      return searches;
    }
    if (name === "search clear") { searches = []; services.clearSearch(); return {count:0}; }
    if (name === "search open") {
      const key = searchKey;
      const selectedSide = ({left:"A",right:"B"})[view.side];
      const hit = uniqueHit(key, selectedSide);
      if (!hit?.id) throw invalid("OBJECT_NOT_FOUND","Pass a result from search find");
      checkScope(hit,view);
      // Compare search carries the applied pair and both occurrence identities.
      // Check them before reducing the hit to a local name or selecting a side.
      if ((!activeAig && view.compare && !a.acceptsCompareSearch?.({ ...hit, side: view.side })) ||
          (!view.compare && hit.searchScope !== undefined))
        throw invalid("STALE_REFERENCE", "Search again in the applied Compare modules");
      if (hit.outsidePath || view.compare && !isSearchTargetInPath(hit.target, view.graph))
        throw invalid("OUTSIDE_PATH","Search result is outside Show Path");
      if (activeAig) return aigCommands({...job,args:[hit.id], binding:hit.bindings?.[0]},activeAig);
      if (!hit.target || !hit.moduleName) throw invalid("INVALID_ARGUMENT","Incomplete search result");
      if (view.compare && hit.moduleName !== view.moduleName) throw invalid("STALE_REFERENCE","Search result belongs to another Compare module");
      if (view.compare) {
        if (hit.target.kind === "module") a.clearCompareSelection(view.side);
        else if (!isSearchTargetPositioned(hit.target, view.graph) ||
            hit.target.kind === "net" && isHiddenOutputRange(view.graph, hit.target.name) ||
            displayedPartialPort(view.graph, hit.objectRef)) {
          // Use the same staged Focused candidate as the workbench. The UI
          // also handles refusals via status text, which is not a receipt.
          await run(() => a.activateSearchResult({ ...hit, side: view.side }));
          const applied = read(view.side);
          const selected = currentSelection(applied);
          if (!isSearchTargetPositioned(hit.target, applied.graph) ||
              selected?.name !== hit.target.name || (hit.target.kind !== "port" && selected.kind !== hit.target.kind)) {
            throw invalid("OBJECT_NOT_VISIBLE", "Search target is unavailable in the current Compare view");
          }
        } else {
          const item = resolveNetlistObject(view,{kind:hit.target.kind,name:hit.target.name});
          select(view,item);
          // The search hit owns this zoom even if the Inspector still shows a result.
          await run(() => a.focusSelectedCell({ objectOnly: true }));
        }
      } else await run(() => a.activateSearchResult(hit));
      return {id:hit.id,moduleName:read(side).moduleName,selection:currentSelection(read(side))};
    }
    if (activeAig) return aigCommands(job,activeAig);
    if (group === "hierarchy") {
      if (view.compare && action !== "enter") throw invalid("DOMAIN_MISMATCH","Open hierarchy in Single view");
      const tree = hierarchy(view.side), rows = hierarchyRows(tree);
      if (action === "list") {
        const filter = (opts.filter || "").toLocaleLowerCase();
        return {items:rows.filter(row => [row.moduleName,row.label,row.instanceName].some(x => x?.toLocaleLowerCase().includes(filter))),
          truncated:tree.truncated};
      }
      if (action === "occurrences") return rows.filter(row => row.moduleName === args[0]);
      let target;
      if (action === "open") target = rows.find(row => row.id === args[0]);
      else if (action === "enter") {
        const {node} = resolveNetlistObject(view,args[0]);
        if (!node?.referencedModuleName) throw invalid("NOT_SUBMODULE","The selected object is not a module instance");
        if (!hasHierarchyImplementation(node)) throw invalid("NOT_SUBMODULE","No implementation is available for this blackbox instance");
        const instance = getCompareNodeName(node);
        const explicit = Boolean(view.occurrence?.occurrencePath?.length);
        const parents = rows.filter(row => row.moduleName === view.moduleName &&
          (!explicit || row.rootModuleName === view.occurrence.rootModuleName &&
          sameOccurrencePath(row.occurrencePath, view.occurrence.occurrencePath)));
        if (!hasUniqueParent(parents, !explicit && tree.truncated)) throw invalid("OCCURRENCE_REQUIRED",
          tree.truncated ? "Hierarchy is incomplete. Choose a parent occurrence" : "Choose a parent occurrence",
          { candidates: parents.map(x => x.id) });
        target = rows.find(row => row.parent === parents[0].id && row.instanceName === instance);
      } else return;
      if (!target) throw invalid("OCCURRENCE_NOT_FOUND","Hierarchy occurrence is unavailable");
      await run(() => {
        if (view.compare) a.exitCompareView({deferSingleRender:true});
        a.selectModule(target.moduleName,{rootModuleName:target.rootModuleName,occurrencePath:target.occurrencePath});
      });
      return target;
    }
    if (group === "selection") {
      if (action === "set") select(view,resolveNetlistSelection(view,args[0]));
      else if (action === "clear") view.side ? a.clearCompareSelection(view.side) : a.setSelectedNode(null);
      else if (action === "zoom") {
        if (!view.selected) throw invalid("NO_SELECTION","Select an object first");
        if (view.side) select(view,resolveNetlistSelection(view,view.selected),false);
        await run(() => a.focusSelectedCell());
      } else if (action !== "get") return;
      const selection = currentSelection(read(side));
      return {selection,tabs:selection ? ["summary","properties","attributes","connections","timing","source","analysis"] : []};
    }
    if (group === "inspect") {
      if (action === "follow") {
        const candidate = reference(args[0]), target = candidate?.target || candidate;
        const { projected, binding } = resolveInspectionFollow(view, target, a.currentHierarchyInspectionContext);
        if (projected) select(view, projected);
        else {
          if (view.side && !binding && !a.selectionTargetExists(view.graph, target) &&
              !(target.kind === "net" && isHiddenOutputRange(view.graph, target.name))) {
            throw invalid("OBJECT_NOT_VISIBLE", "Connection is outside the current Compare view");
          }
          await run(() => view.side ? a.navigateCompareSelectionTarget(binding || target, view.side)
            : a.navigateSingleSelectionTarget(binding || target));
        }
        const selection = currentSelection(read(view.side));
        const expected = projected?.id || (target.kind === "net" ? "net:" + target.name : target.id);
        if (!selection || selection.id !== expected || target.terminalId && selection.objectRef?.terminalId !== target.terminalId ||
            binding && !sameOccurrence(selection, binding)) {
          throw invalid("OBJECT_NOT_VISIBLE","Connection could not be selected in the current view");
        }
        return {selection};
      }
      if (!args[0] && readAnalysisTarget()) throw invalid("NO_SELECTION","Choose an object or pass an explicit object reference");
      return readRemoteInspection(job,view,a.currentHierarchyInspectionContext);
    }
    if (group === "focus") {
      if (action === "list") return roots(view,opts.filter);
      if (action === "depth") {
        const depths = [opts.fanin ?? view.fanin,opts.fanout ?? view.fanout].map(x => number(x,"depth"));
        if (depths.some(x => !Number.isInteger(x) || x < 0)) throw invalid("INVALID_ARGUMENT","Depth must be an unsigned integer");
        if (opts.fanin !== undefined || opts.fanout !== undefined) {
          elements.faninDepthInput.value = String(depths[0]); elements.fanoutDepthInput.value = String(depths[1]);
          await run(() => a.handleFocusedDepthChange());
        }
      } else if (action === "clear") await run(() => a.clearFocusedRoots(view.side));
      else {
        const occurrence = parseOccurrence(opts.occurrence);
        if (occurrence && !sameOccurrencePath(occurrence, view.occurrence?.occurrencePath || []))
          throw invalid("STALE_REFERENCE","Focused target belongs to another occurrence");
        const depths = parseFocusDepths(opts, view);
        const ids = args.map(value => {
          const hit = uniqueHit(value, ({left:"A",right:"B"})[view.side]);
          const item = resolveNetlistObject(view,hit || value);
          if (item.node && item.node.kind !== "cell") throw invalid("INVALID_ROOT","Choose a cell or a net");
          if (["remove","activate"].includes(action) && !view.roots.includes(item.id)) throw invalid("ROOT_NOT_FOUND","Unknown Focused root");
          return item.id;
        });
        await run(() => a.runViewHistoryTransaction({label:name},() => a.changeFocusedRoots(action,ids,view.side,depths)));
      }
      return roots(read(side));
    }
    if (group === "history") {
      const delta = action === "back" ? -1 : 1, next = view.historyIndex + delta;
      if (next < 0 || next >= view.historyCount) throw invalid("HISTORY_BOUNDARY","No view in that direction");
      await run(() => a.navigateViewHistory(delta));
      return {index:read().historyIndex,moduleName:read().moduleName};
    }
    if (group === "viewport") {
      const apply = (next, gesture) => a.runViewHistoryTransaction({label:name},() => {
        if (view.side) { a.setCompareTransform(view.side,next,undefined,gesture); a.applyCompareTransforms(); }
        else { a.setSingleTransform(next); a.applyTransform(); }
        a.commitViewHistory();
      });
      return runViewportCommand(job,view.transform,view.mount,apply,a.fitToView) || {...read(side).transform};
    }
    if (group === "view") {
      if (action === "mode") {
        await run(() => a.setViewMode(args[0], side));
        if (view.compare && !side) return { modes: { A: read("left").mode, B: read("right").mode } };
        return roots(read(side));
      }
      if (action === "focused" && !view.roots.length && (!view.selected || readAnalysisTarget()))
        throw invalid("NO_SELECTION","Select a Focused root");
      if (action === "focused" && view.compare && !view.roots.length) {
        const target = resolveNetlistObject(view,view.selected);
        if (target.node && target.node.kind !== "cell") throw invalid("INVALID_ROOT","Choose a cell or net to focus");
      }
      await run(() => a.setViewMode(action));
      return roots(read(side));
    }
    return layout(job,view);
  };
}
